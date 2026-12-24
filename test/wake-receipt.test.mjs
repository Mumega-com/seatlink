import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import { Seat } from "../lib/seat.mjs";
import { BotSeat, formatBotNotice, WAKE_LOOK_MS } from "../lib/bot-seat.mjs";
import { toHint } from "../lib/hints.mjs";
import { canonicalWakeReceiptMessage, postWakeReceipt, makeWakeReceipter, proofIdOf, WAKE_RECEIPT_DOMAIN } from "../lib/wake-receipt.mjs";
import { mintHostTicket } from "../lib/channel.mjs";
import { makeOrca } from "../lib/orca.mjs";
import { seatlinkVersion, userAgent } from "../lib/user-agent.mjs";

// A fixed Ed25519 key (seed = 32 bytes of 0x07). Ed25519 signatures are deterministic.
const JWK = { crv: "Ed25519", d: "BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc", x: "6kpsY-KcUgq-9VB7Ey7F-ZVHdq6-vnuSQh7qaRRG0iw", kty: "OKP" };
const KEY = crypto.createPrivateKey({ key: JWK, format: "jwk" });
const PUB = crypto.createPublicKey(KEY);
const HOST = "11111111-1111-4111-8111-111111111111";
const AGENT = "22222222-2222-4222-8222-222222222222";
const BOT = "5eed0006-0000-4000-8000-000000000006";
const PROOF = "wprf_" + "ab12".repeat(8);
const PROOF2 = "wprf_" + "cd34".repeat(8);
const RID = (p) => `wake-proof:${p}`;
const hint = (seq, extra = {}) => toHint({ id: `msg-${seq}`, seq, from_agent: "alpha", kind: "message", request_id: `req-${seq}`, ...extra });
const testHint = (seq, proof = PROOF) => hint(seq, { from_agent: "mupot-onboarding", request_id: RID(proof) });

const json = (status, body) => new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
function recorder(answers) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    const a = answers[Math.min(calls.length - 1, answers.length - 1)];
    if (a instanceof Error) throw a;
    return typeof a === "function" ? a() : a;
  };
  return { calls, fetchImpl };
}
const post = (fetchImpl, extra = {}) =>
  postWakeReceipt({ api: "https://pot.example/", tenant: "acme-pot", hostAgentId: HOST, agentId: AGENT, key: KEY, proofId: PROOF, messageId: "msg-1", seq: 5, fetchImpl, sleep: async () => {}, ...extra });

// ---- signed bytes and body --------------------------------------------------------------

test("signed bytes are exactly the contract's lines, and the signature matches a written-down value", () => {
  const args = { tenant: "acme-pot", host_agent_id: HOST, agent_id: AGENT, proof_id: PROOF, message_id: "msg-0001", seq: 42, ts: 1800000000, nonce: "nonce_0123456789abcdef" };
  const bytes = canonicalWakeReceiptMessage(args).toString("utf8");
  assert.equal(
    bytes,
    "seat-events-wake-receipt:v1\nacme-pot\n11111111-1111-4111-8111-111111111111\n22222222-2222-4222-8222-222222222222\nwprf_ab12ab12ab12ab12ab12ab12ab12ab12\nmsg-0001\n42\nidle\n1800000000\nnonce_0123456789abcdef",
  );
  assert.equal(WAKE_RECEIPT_DOMAIN, "seat-events-wake-receipt:v1");
  assert.equal(crypto.sign(null, Buffer.from(bytes), KEY).toString("base64url"), "g0i88J9spy_Pg1IAeKlUWaOU0BejNoPofBAIxNpGSS_2auWcCEmhADhNH611nUgTKIqa1C2s97rDy_p_mS06Ag");
});

test("the request body has exactly the contract's keys, a valid signature, and no redirect is followed", async () => {
  const r = recorder([json(200, { ok: true })]);
  const out = await post(r.fetchImpl, { nowSec: () => 1800000000 });
  assert.deepEqual(out, { ok: true });
  assert.equal(r.calls.length, 1);
  const { url, init, body } = r.calls[0];
  assert.equal(url, "https://pot.example/api/fleet/events/wake-receipt");
  assert.equal(init.method, "POST");
  assert.equal(init.redirect, "manual");
  assert.deepEqual(Object.keys(body).sort(), ["agent_id", "host_agent_id", "idle", "message_id", "nonce", "proof_id", "seq", "sig", "ts"]);
  assert.equal(body.idle, true);
  assert.equal(body.seq, 5);
  assert.match(body.nonce, /^[A-Za-z0-9_-]{16,128}$/);
  const bytes = canonicalWakeReceiptMessage({ tenant: "acme-pot", host_agent_id: HOST, agent_id: AGENT, proof_id: PROOF, message_id: "msg-1", seq: 5, ts: body.ts, nonce: body.nonce });
  assert.ok(crypto.verify(null, bytes, PUB, Buffer.from(body.sig, "base64url")));
  assert.match(init.headers["User-Agent"], /^mupot-seatlink\/\d+\.\d+\.\d+/);
});

test("User-Agent carries the package version on the ticket request and the receipt", async () => {
  assert.equal(seatlinkVersion(), JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")).version);
  assert.equal(userAgent(), `mupot-seatlink/${seatlinkVersion()}`);
  let seen;
  await mintHostTicket({ api: "https://pot.example", tenant: "acme-pot", hostAgentId: HOST, key: KEY, agents: [AGENT], fetchImpl: async (u, i) => ((seen = i.headers), json(404, {})) });
  assert.equal(seen["User-Agent"], userAgent());
});

// ---- answers ----------------------------------------------------------------------------

test("answer codes: 200 and 409 already_recorded are done; other 409, 400, 401, 403, 404 are final, one request", async () => {
  for (const [res, ok] of [
    [json(200, {}), true],
    [json(409, { detail: "already_recorded" }), true],
    [json(409, { detail: "replay" }), false],
    [json(409, { detail: "something_else" }), false],
    [json(409, "not json"), false],
    [json(400, {}), false],
    [json(401, {}), false],
    [json(403, {}), false],
    [json(404, {}), false],
    [new Response(null, { status: 302, headers: { location: "https://elsewhere.example/" } }), false],
  ]) {
    const r = recorder([res]);
    const out = await post(r.fetchImpl);
    assert.equal(out.ok, ok, `status ${res.status}`);
    assert.equal(r.calls.length, 1, `status ${res.status} is not repeated`);
  }
});

test("429, 503 and a network error are tried exactly once more, with a new nonce and a new ts", async () => {
  for (const first of [json(429, {}), json(503, {}), new TypeError("fetch failed")]) {
    let t = 1000;
    const r = recorder([first, json(200, {})]);
    const out = await post(r.fetchImpl, { nowSec: () => t++ });
    assert.equal(out.ok, true);
    assert.equal(r.calls.length, 2);
    assert.notEqual(r.calls[0].body.nonce, r.calls[1].body.nonce);
    assert.notEqual(r.calls[0].body.ts, r.calls[1].body.ts);
    assert.notEqual(r.calls[0].body.sig, r.calls[1].body.sig);
  }
  const r = recorder([json(503, {}), json(503, {}), json(200, {})]);
  const out = await post(r.fetchImpl);
  assert.equal(out.ok, false);
  assert.equal(out.status, 503);
  assert.equal(r.calls.length, 2, "never a third request");
});

test("no repeat once the 20 seconds are used up", async () => {
  let now = 0;
  const r = recorder([() => ((now += 21_000), json(503, {})), json(200, {})]);
  const out = await post(r.fetchImpl, { nowMs: () => now });
  assert.equal(out.ok, false);
  assert.equal(r.calls.length, 1);
});

test("only a few KB of the answer are read", async () => {
  let pulled = 0;
  const stream = new ReadableStream({ pull(c) { pulled += 1024; c.enqueue(new Uint8Array(1024).fill(32)); } });
  const out = await post(recorder([new Response(stream, { status: 409 })]).fetchImpl);
  assert.equal(out.ok, false);
  assert.ok(pulled <= 4096 + 4096, `pulled ${pulled}`);
});

test("proofIdOf accepts only wake-proof:wprf_<32 hex> from mupot-onboarding", () => {
  const T = (request_id, from_agent = "mupot-onboarding") => ({ request_id, from_agent });
  assert.equal(proofIdOf(T(RID(PROOF))), PROOF);
  for (const bad of [PROOF, `wake-proof:wprf_${"A".repeat(32)}`, `wake-proof:wprf_${"a".repeat(31)}`, "wake-proof:other", null, `x wake-proof:${PROOF}`]) assert.equal(proofIdOf(T(bad)), null);
  for (const from of ["alpha", "mupot-onboarding2", "Mupot-Onboarding", "", null]) assert.equal(proofIdOf(T(RID(PROOF), from)), null, String(from));
});

// ---- terminal seat ----------------------------------------------------------------------

function terminal({ idle = true, receipter } = {}) {
  const logs = [], receipts = [], cursors = {}, calls = [];
  const orca = {
    async sendPrompt(h, text) { calls.push(["send", text]); return { accepted: true }; },
    async isIdle() { calls.push(["idle"]); if (idle instanceof Error) throw idle; return idle; },
  };
  const f = recorder([json(200, {})]);
  const wake = receipter ?? makeWakeReceipter({ api: "https://pot.example", tenant: "acme-pot", identity: () => ({ hostAgentId: HOST, key: KEY }), fetchImpl: f.fetchImpl, sleep: async () => {} });
  const seat = new Seat({
    spec: { seat: "term-seat", mupot_agent_id: AGENT },
    fleet: "f", live: true, orca,
    registry: { lookup: () => ({ handle: "term_1", tabId: "t", leafId: "l" }), rebind: async () => null },
    receipt: (k, x) => receipts.push({ k, ...x }), setCursor: (a, s) => (cursors[a] = s), log: (l) => logs.push(l), wake,
  });
  return { seat, calls, logs, receipts, cursors, f, wake };
}

test("terminal seat: a notice typed after the done event gets a receipt, with the hint's id and seq", async () => {
  const t = terminal();
  t.seat.onStatus("done");
  t.seat.onHints([hint(3), testHint(4)]);
  await t.seat.chain; await t.wake.drain();
  assert.equal(t.f.calls.length, 1);
  assert.equal(t.f.calls[0].body.message_id, "msg-4");
  assert.equal(t.f.calls[0].body.seq, 4);
  assert.equal(t.f.calls[0].body.agent_id, AGENT);
  assert.ok(t.logs.includes("term-seat: wake test confirmed"));
});

test("terminal seat: a probe that said idle gives a receipt; a failed or negative probe sends no notice and no receipt", async () => {
  const ok = terminal({ idle: true });
  ok.seat.onHints([testHint(4)]);
  await ok.seat.chain; await ok.wake.drain();
  assert.equal(ok.f.calls.length, 1);
  for (const idle of [false, new Error("timeout")]) {
    const t = terminal({ idle });
    t.seat.onHints([testHint(4)]);
    await t.seat.chain; await t.wake.drain();
    assert.equal(t.calls.filter((c) => c[0] === "send").length, 0);
    assert.equal(t.f.calls.length, 0);
  }
});

test("terminal seat: a busy agent gets no receipt for the held notice; the one sent after done gets it", async () => {
  const t = terminal();
  t.seat.onStatus("working");
  t.seat.onHints([testHint(4)]);
  await t.seat.chain; await t.wake.drain();
  assert.equal(t.f.calls.length, 0);
  t.seat.onStatus("done");
  await t.seat.chain; await t.wake.drain();
  assert.equal(t.f.calls.length, 1);
});

test("terminal seat: a refused send gives no receipt; observe mode sends nothing", async () => {
  const t = terminal();
  t.seat.orca.sendPrompt = async () => ({ accepted: false });
  t.seat.onStatus("done");
  t.seat.onHints([testHint(4)]);
  await t.seat.chain; await t.wake.drain();
  assert.equal(t.f.calls.length, 0);
  const o = terminal();
  o.seat.live = false;
  o.seat.onStatus("done");
  o.seat.onHints([testHint(4)]);
  await o.seat.chain; await o.wake.drain();
  assert.equal(o.f.calls.length, 0);
  assert.equal(o.calls.length, 0);
});

test("terminal seat: ordinary mail makes no request", async () => {
  const t = terminal();
  t.seat.onStatus("done");
  t.seat.onHints([hint(1), hint(2)]);
  await t.seat.chain; await t.wake.drain();
  assert.equal(t.f.calls.length, 0);
  assert.ok(!t.logs.some((l) => /wake test/.test(l)));
});

// ---- bot seat ---------------------------------------------------------------------------

// The real shape of `orca agent show <id> --json`, trimmed: the state lives in `places`, never at the top.
const shown = (id, states) => ({ orcaSessionId: id, places: states.map((state) => ({ orcaSessionId: id, state })) });

function bot({ spec = {}, chats, show, send, wakeLookMs = 200, fetchAnswers = [json(200, {})] } = {}) {
  const events = [], logs = [], receipts = [], cursors = {};
  const f = recorder(fetchAnswers);
  const orcaCalls = [];
  const orca = {
    async sendMail(args) {
      events.push("send");
      orcaCalls.push(["sendMail", args]);
      return send ? send(args) : { accepted: true, verified: true, messageId: "msg_1", requestId: "r1" };
    },
    async botChats(b) { events.push("look"); orcaCalls.push(["botChats", b]); return chats ? chats() : [{ id: "chat-home", home: true, homeOf: "owner" }, { id: "chat-other", home: false }]; },
    async agentShow(id) { orcaCalls.push(["agentShow", id]); return show ? show(id) : shown(id, ["done"]); },
  };
  const fetchImpl = async (u, i) => { events.push("receipt"); return f.fetchImpl(u, i); };
  const wake = makeWakeReceipter({ api: "https://pot.example", tenant: "acme-pot", identity: () => ({ hostAgentId: HOST, key: KEY }), fetchImpl, sleep: async () => {} });
  const seat = new BotSeat({
    spec: { seat: "helper", mupot_agent_id: AGENT, delivery_kind: "bot", bot_id: BOT, inbox_mode: "attached", ...spec },
    fleet: "f", live: true, orca, registry: { lookup: () => null },
    receipt: (k, x) => receipts.push({ k, ...x }), setCursor: (a, s) => (cursors[a] = s), log: (l) => logs.push(l), wake, wakeLookMs,
  });
  return { seat, events, logs, receipts, cursors, f, wake, orcaCalls, go: async (...h) => { seat.onHints(h); await seat.chain; await wake.drain(); } };
}

test("bot seat: Home chat done -> notice, then receipt; the order is look, send, receipt", async () => {
  const b = bot();
  await b.go(testHint(4));
  assert.deepEqual(b.events, ["look", "send", "receipt"]);
  assert.deepEqual(b.orcaCalls.find((c) => c[0] === "agentShow"), ["agentShow", "chat-home"]);
  assert.deepEqual(b.orcaCalls.find((c) => c[0] === "botChats"), ["botChats", BOT]);
  assert.equal(b.f.calls[0].body.message_id, "msg-4");
  assert.ok(b.logs.includes("helper: wake test confirmed"));
  assert.equal(b.cursors[AGENT], 4);
});

test("bot seat: working, blocked, waiting, unknown value: notice goes out, no receipt, the reason is logged", async () => {
  for (const [state, text] of [["working", /busy/], ["blocked", /busy/], ["waiting", /busy/], ["sleeping", /could not be read/], [undefined, /could not be read/]]) {
    const b = bot({ show: (id) => shown(id, [state]) });
    await b.go(testHint(4));
    assert.deepEqual(b.events.filter((e) => e !== "look"), ["send"], String(state));
    assert.equal(b.cursors[AGENT], 4);
    assert.ok(b.logs.some((l) => /wake test not confirmed/.test(l) && text.test(l)), `${state}: ${b.logs}`);
  }
});

test("bot seat: no Home chat, two Home chats, an error, a bad answer, an other chat: notice goes out, no receipt", async () => {
  const cases = [
    { chats: () => [{ id: "c1", home: false }] },
    { chats: () => [] },
    { chats: () => [{ id: "a", home: true, homeOf: "owner" }, { id: "b", home: true, homeOf: "owner" }] },
    { chats: () => [{ id: "a", home: true, homeOf: "someone" }] },
    { chats: () => { throw new Error("orca down"); } },
    { chats: () => "garbage" },
    { show: () => { throw new Error("no such chat"); } },
    { show: () => null },
    { show: () => shown("other-chat", ["done"]) },
    { show: (id) => ({ orcaSessionId: "other-chat", places: [{ orcaSessionId: id, state: "done" }] }) }, // the answer itself names another chat
    { show: () => ({ state: "done" }) }, // the old guessed shape: state at the top only
    { show: (id) => ({ orcaSessionId: id, places: [] }) },
    { show: (id) => ({ orcaSessionId: id }) },
    { show: (id) => ({ orcaSessionId: id, places: [{ state: "done" }] }) }, // a place without its id
    { show: (id) => ({ orcaSessionId: id, places: [{ orcaSessionId: "other-chat", state: "done" }] }) },
    { show: (id) => ({ orcaSessionId: id, places: [{ orcaSessionId: id, state: "done" }, { orcaSessionId: "other-chat", state: "done" }] }) },
    { show: (id) => shown(id, ["done", "sleeping"]) },
  ];
  for (const c of cases) {
    const b = bot(c);
    await b.go(testHint(4));
    assert.ok(b.events.includes("send") && !b.events.includes("receipt"), JSON.stringify(Object.keys(c)));
    assert.equal(b.cursors[AGENT], 4);
    assert.ok(b.logs.some((l) => /wake test not confirmed: the agent's state could not be read/.test(l)));
  }
});

test("bot seat: places decide: two done is idle, one working among done is busy", async () => {
  const two = bot({ show: (id) => shown(id, ["done", "done"]) });
  await two.go(testHint(4));
  assert.deepEqual(two.events, ["look", "send", "receipt"]);
  for (const odd of ["working", "blocked", "waiting"]) {
    const b = bot({ show: (id) => shown(id, ["done", odd]) });
    await b.go(testHint(4));
    assert.ok(b.events.includes("send") && !b.events.includes("receipt"), odd);
    assert.ok(b.logs.some((l) => /wake test not confirmed.*busy/.test(l)), odd);
  }
});

test("bot seat: a look that hangs is cut off, the mail still goes out, no receipt", async () => {
  const b = bot({ show: () => new Promise(() => {}), wakeLookMs: 30 });
  await b.go(testHint(4));
  assert.deepEqual(b.events.filter((e) => e !== "look"), ["send"]);
  assert.equal(b.cursors[AGENT], 4);
  assert.equal(WAKE_LOOK_MS, 5000);
});

test("bot seat: a bot_chat is read directly, without listing chats", async () => {
  const b = bot({ spec: { bot_chat: "chat_9" } });
  await b.go(testHint(4));
  assert.ok(!b.orcaCalls.some((c) => c[0] === "botChats"));
  assert.deepEqual(b.orcaCalls.find((c) => c[0] === "agentShow"), ["agentShow", "chat_9"]);
  assert.equal(b.f.calls.length, 1);
});

test("mail seat: a chat address is read directly", async () => {
  const b = bot({ spec: { delivery_kind: "mail", mail_to: "orca_session_id:chat_7", bot_id: undefined } });
  await b.go(testHint(4));
  assert.deepEqual(b.orcaCalls.find((c) => c[0] === "agentShow"), ["agentShow", "chat_7"]);
  assert.equal(b.f.calls.length, 1);
});

test("bot seat: a remote bot gets the notice and no receipt, and no look", async () => {
  const b = bot({ spec: { bot_id: undefined, bot_name: "remote-helper", bot_on: "envx", bot_from: "orca_session_id:abc" } });
  await b.go(testHint(4));
  assert.ok(!b.orcaCalls.some((c) => c[0] === "botChats" || c[0] === "agentShow"));
  assert.equal(b.f.calls.length, 0);
  assert.equal(b.events.includes("send"), true);
  assert.ok(b.logs.some((l) => /wake test not confirmed/.test(l)));
});

test("bot seat: mail refused or failing -> no receipt, batch stays pending", async () => {
  for (const send of [() => ({ accepted: false }), () => { throw new Error("paused"); }]) {
    const b = bot({ send });
    await b.go(testHint(4));
    assert.equal(b.f.calls.length, 0);
    assert.equal(b.cursors[AGENT], undefined);
    assert.equal(b.seat.queue.size, 1);
  }
});

test("bot seat: a batch with a test hint among ordinary ones gets one receipt for the test hint only", async () => {
  const b = bot();
  await b.go(hint(1), testHint(2), hint(3));
  assert.equal(b.f.calls.length, 1);
  assert.equal(b.f.calls[0].body.seq, 2);
  assert.equal(b.f.calls[0].body.message_id, "msg-2");
});

test("bot seat: two test hints in one batch get two receipts after one look and one notice", async () => {
  const b = bot();
  await b.go(testHint(2), testHint(3, PROOF2));
  assert.equal(b.f.calls.length, 2);
  assert.deepEqual(b.f.calls.map((c) => c.body.proof_id).sort(), [PROOF, PROOF2].sort());
  assert.notEqual(b.f.calls[0].body.nonce, b.f.calls[1].body.nonce);
  assert.equal(b.orcaCalls.filter((c) => c[0] === "sendMail").length, 1);
  assert.equal(b.orcaCalls.filter((c) => c[0] === "agentShow").length, 1);
});

test("bot seat: no test hint -> no extra Orca call, no request, no wake log line", async () => {
  const b = bot();
  await b.go(hint(1), hint(2));
  assert.deepEqual(b.orcaCalls.map((c) => c[0]), ["sendMail"]);
  assert.equal(b.f.calls.length, 0);
  assert.ok(!b.logs.some((l) => /wake test/.test(l)));
});

test("a proof id gets at most one receipt in one process, even if its hint comes again", async () => {
  const b = bot({ spec: { bot_debounce_ms: 0, mail_debounce_ms: 0 } });
  await b.go(testHint(2));
  assert.equal(b.f.calls.length, 1);
  await b.go(testHint(9)); // same proof id, a later message: still no second receipt
  assert.equal(b.f.calls.length, 1);
  assert.equal(b.orcaCalls.filter((c) => c[0] === "sendMail").length, 2, "the notice itself is not suppressed");
});

test("the server refusing the receipt is logged with the status and changes nothing else", async () => {
  const b = bot({ fetchAnswers: [json(403, {})] });
  await b.go(testHint(4));
  assert.ok(b.logs.includes("helper: wake test not confirmed: the server refused it (HTTP 403)"));
  assert.equal(b.cursors[AGENT], 4);
});

test("observe mode: no look, no receipt", async () => {
  const b = bot();
  b.seat.live = false;
  await b.go(testHint(4));
  assert.deepEqual(b.orcaCalls, []);
  assert.equal(b.f.calls.length, 0);
});

// ---- failure isolation ------------------------------------------------------------------

test("when the new part throws, the notice still goes out and the cursor still moves (bot and terminal)", async () => {
  const throwing = { testHints() { throw new Error("boom"); }, confirm() { throw new Error("boom"); } };
  const b = bot();
  b.seat.wake = throwing;
  b.seat.onHints([testHint(4)]);
  await b.seat.chain;
  assert.equal(b.cursors[AGENT], 4);
  assert.ok(b.events.includes("send"));
  const t = terminal({ receipter: throwing });
  t.seat.onStatus("done");
  t.seat.onHints([testHint(4)]);
  await t.seat.chain;
  assert.equal(t.cursors[AGENT], 4);
  assert.equal(t.calls.filter((c) => c[0] === "send").length, 1);
  // a receipter whose confirm rejects asynchronously
  const b2 = bot();
  b2.seat.wake = { testHints: () => [{ proofId: PROOF, messageId: "m", seq: 4 }], confirm: () => Promise.reject(new Error("late boom")) };
  b2.seat.onHints([testHint(4)]);
  await b2.seat.chain;
  assert.equal(b2.cursors[AGENT], 4);
});

test("an unreadable host key or a failing fetch never throws out of the receipter", async () => {
  const logs = [];
  const r = makeWakeReceipter({ api: "https://pot.example", tenant: "t", identity: () => ({ hostAgentId: HOST, key: null }), fetchImpl: async () => { throw new Error("x"); }, sleep: async () => {} });
  await r.confirm({ seat: "s", agentId: AGENT, tests: [{ proofId: PROOF, messageId: "m", seq: 1 }], idle: true, log: (l) => logs.push(l) });
  assert.ok(logs.some((l) => /not confirmed/.test(l)));
  const r2 = makeWakeReceipter({ api: "https://pot.example", tenant: "t", identity: () => { throw new Error("boom"); }, sleep: async () => {} });
  await r2.confirm({ seat: "s", agentId: AGENT, tests: [{ proofId: PROOF2, messageId: "m", seq: 1 }], idle: true, log: (l) => logs.push(l) });
});

// ---- no ids in what a person or a file sees ---------------------------------------------

test("no request id, proof id or body appears in a notice, a log line, or a receipt record", async () => {
  const hex = PROOF.slice(5);
  const b = bot();
  await b.go(testHint(4, PROOF));
  const sent = b.orcaCalls.find((c) => c[0] === "sendMail")[1];
  const everything = JSON.stringify([sent, b.logs, b.receipts]);
  assert.ok(!everything.includes(PROOF) && !everything.includes(hex) && !everything.includes("wake-proof:"), everything);
  const t = terminal();
  t.seat.onStatus("done");
  t.seat.onHints([testHint(4)]);
  await t.seat.chain; await t.wake.drain();
  const all2 = JSON.stringify([t.calls, t.logs, t.receipts]);
  assert.ok(!all2.includes(PROOF) && !all2.includes(hex));
  const { body } = formatBotNotice("helper", AGENT, { count: 1, minSeq: 4, maxSeq: 4, ids: ["msg-4"], overflow: 0, dispatches: 0 }, [testHint(4)]);
  assert.ok(!body.includes(hex));
  assert.match(body, /Request id hashes \(sha256, 8 hex\): [0-9a-f]{8}/);
});

test("terminal seat: a delivery without proven idle sends no receipt (guess, timeout, failed probe)", async () => {
  const t = terminal({ idle: false }); // the normal path holds the notice back
  t.seat.onHints([testHint(4)]);
  await t.seat.chain;
  await t.seat.deliver({ handle: "term_1" }); // idleProven not given
  await t.wake.drain();
  assert.equal(t.calls.filter((c) => c[0] === "send").length, 1, "the notice itself is unchanged");
  assert.equal(t.f.calls.length, 0);
  assert.ok(t.logs.some((l) => /wake test not confirmed/.test(l)));
});

// ---- conversation text never leaves the orca wrapper ------------------------------------

const MARK = "zebra-marker-secret";
const SID = "11111111-1111-4111-8111-111111111111";
const realShow = () => ({ orcaSessionId: SID, kind: "chat", places: [{ orcaSessionId: SID, kind: "chat", agent: "codex", state: "done", title: MARK, lastAssistantMessage: MARK, updatedAt: 1 }] });
// A fake `orca` program: answers by its arguments with the given JSON (or a failure).
const fakeCli = (answer) => (cli, args, opts, cb) => {
  const a = answer(args);
  if (a instanceof Error) return cb(Object.assign(new Error(`${a.message} ${MARK}`), { code: 1 }), JSON.stringify({ ok: false, error: { code: "boom", message: `bad ${MARK}` } }));
  cb(null, typeof a === "string" ? a : JSON.stringify({ ok: true, result: a }));
};

test("orca wrapper: agentShow and botChats keep only the fields that are read", async () => {
  const o = makeOrca({ cli: "orca", exec: fakeCli((args) => (args[0] === "agent" ? realShow() : { chats: [{ id: "c1", home: true, homeOf: "owner", title: MARK, lastAssistantMessage: MARK }] })) });
  const shownAnswer = await o.agentShow(SID);
  assert.deepEqual(shownAnswer, { orcaSessionId: SID, places: [{ orcaSessionId: SID, state: "done" }] });
  assert.deepEqual(await o.botChats("b"), { chats: [{ id: "c1", home: true, homeOf: "owner" }] });
  assert.ok(!JSON.stringify([shownAnswer]).includes(MARK));
});

test("orca wrapper: a broken answer or a failed call never carries the text", async () => {
  for (const answer of [() => ({ title: MARK, places: "x" + MARK }), () => `{not json ${MARK}`, () => new Error("fail")]) {
    const o = makeOrca({ cli: "orca", exec: fakeCli(answer) });
    for (const call of [() => o.agentShow(SID), () => o.botChats("b")]) {
      let out;
      try { out = JSON.stringify(await call()); } catch (e) { out = `${e.message} ${e.stack} ${JSON.stringify(e)}`; }
      assert.ok(!out.includes(MARK), out);
    }
  }
});

test("bot seat on the real wrapper: the text reaches no log line, receipt record or mail", async () => {
  const o = makeOrca({ cli: "orca", exec: fakeCli((args) => (args[0] === "agent" ? { ...realShow(), orcaSessionId: SID } : { chats: [{ id: SID, home: true, homeOf: "owner", title: MARK }] })) });
  const b = bot();
  const orca = { ...b.seat.orca, botChats: (x) => o.botChats(x), agentShow: (x) => o.agentShow(x) };
  b.seat.orca = orca;
  await b.go(testHint(4));
  assert.deepEqual(b.events.filter((e) => e !== "look"), ["send", "receipt"]);
  assert.ok(!JSON.stringify([b.logs, b.receipts, b.orcaCalls]).includes(MARK));
});
