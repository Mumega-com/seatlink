// A wake test is confirmed only when the SAME chat that was idle took the notice (lib/bot-seat.mjs,
// proveSameChat). Every test here goes through the real wrappers in lib/orca.mjs: a fake `orca`
// program (an exec stand-in that prints the real shapes, one world shared by all commands) answers
// `bot chats`, `agent show`, `orchestration send`, `orchestration inbox` and `orchestration run-show`.
// The clock is fake: every command takes `cmdMs`, every pause advances it. No test waits for real.
import { test, mock } from "node:test";
import { getEventListeners } from "node:events";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BotSeat, SAME_CHAT_MS, SAME_CHAT_QUESTIONS, formatBotNotice } from "../lib/bot-seat.mjs";
import { makeOrca } from "../lib/orca.mjs";
import { makeWakeReceipter, readSmall, STOP_WAIT_MS } from "../lib/wake-receipt.mjs";

const KEY = crypto.generateKeyPairSync("ed25519").privateKey;
const HOST = "11111111-1111-4111-8111-111111111111";
const AGENT = "22222222-2222-4222-8222-222222222222";
const BOT = "5eed0006-0000-4000-8000-000000000006";
const PROOF = "wprf_" + "ab12".repeat(8);
const hint = (seq, extra = {}) => ({ id: `msg-${seq}`, seq, from_agent: "alpha", kind: "message", request_id: `req-${seq}`, ...extra });
const testHint = (seq, proof = PROOF) => hint(seq, { from_agent: "mupot-onboarding", request_id: `wake-proof:${proof}` });
const MARK = "SECRET-TEXT-9f3";
const T0 = Date.parse("2026-01-01T10:00:10.300Z");
const iso = (ms) => new Date(ms).toISOString().replace(/\.\d+Z$/, "Z");
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const HANG = Symbol("hang");

function rig({ spec = {}, cmdMs = 500, world: w = {}, fetchAnswer = () => json(200, {}), hooks = {}, later = false } = {}) {
  let now = T0;
  let stepped = 0; // wall-clock steps the monotonic clock does not see
  const timers = [];
  const cmds = []; // command names, in order
  const ev = []; // what happened, in order
  const sends = [];
  const logs = [], receipts = [], cursors = {};
  const count = {};
  const world = {
    H: "chat-home",
    chats: null, // default: one Home chat, open
    state: "done",
    kind: "chat",
    placeKind: "chat",
    agentShowError: false,
    runId: "run_1",
    toHandle: undefined, // default `run:<runId>`
    omitRun: false,
    gen: 1,
    handle: null, // coordinator_handle of the run: null for a chat, a string for a terminal window
    created: "2026-01-01T09:00:00Z",
    updated: "2026-01-01T09:00:00Z",
    runShowAnswer: null,
    inbox: (n) => [{ id: "msg_1", type: "handoff", from: "x", to: `run:${world.runId}`, subject: MARK, handled: n >= 2 }],
    sendAnswer: null,
    ...w,
  };
  const chatList = () => world.chats ?? [{ id: world.H, title: MARK, home: true, homeOf: "owner", closed: false }, { id: "chat-old", title: MARK, home: false, homeOf: "owner", closed: true }];
  const ok = (result) => JSON.stringify({ ok: true, result });
  const exec = (cli, args, opts, cb) => {
    if (!later) return answerNow(cli, args, opts, cb);
    const what = args[1];
    ev.push(`ask:${what}`);
    // The list of chats answers later than the other commands, so two reads started together finish the run first.
    let turns = what === "chats" ? 3 : 1;
    const turn = () => (--turns ? setImmediate(turn) : answerNow(cli, args, opts, (...a) => { ev.push(`answer:${what}`); cb(...a); }));
    setImmediate(turn);
  };
  const answerNow = (cli, args, opts, cb) => {
    const name = args[0] === "orchestration" ? `${args[0]} ${args[1]}` : `${args[0]} ${args[1]}`;
    const key = { "bot chats": "chats", "agent show": "show", "orchestration send": "send", "orchestration inbox": "inbox", "orchestration run-show": "run" }[name];
    cmds.push(key);
    count[key] = (count[key] ?? 0) + 1;
    now += cmdMs;
    const n = count[key];
    const hooked = hooks[key]?.(n, world);
    if (hooked === HANG) return; // never answers
    if (hooked && hooked.raw !== undefined) return cb(null, hooked.raw);
    if (hooked && hooked.fail) return cb(Object.assign(new Error(`boom ${MARK}`), { code: 1 }), JSON.stringify({ ok: false, error: { code: "boom", message: `bad ${MARK}` } }));
    if (key === "chats") {
      ev.push("chats");
      return cb(null, ok({ chats: chatList() }));
    }
    if (key === "show") {
      ev.push("show");
      if (world.agentShowError) return cb(Object.assign(new Error("x"), { code: 1 }), JSON.stringify({ ok: false, error: { code: "no_such_chat", message: "x" } }));
      const id = args[2];
      return cb(null, ok({ orcaSessionId: id, kind: world.kind, places: [{ orcaSessionId: id, kind: world.placeKind, agent: "claude", state: world.state, title: MARK, lastAssistantMessage: MARK }] }));
    }
    if (key === "send") {
      sends.push(args);
      ev.push("send");
      if (world.sendAnswer) return cb(null, world.sendAnswer);
      const m = { id: "msg_1", type: "handoff", from_handle: "mupot-seatlink", created_at: iso(now), delivered_at: null };
      if (!world.omitRun) {
        m.run_id = world.runId;
        m.to_handle = world.toHandle ?? `run:${world.runId}`;
      } else m.to_handle = world.toHandle ?? `orca_session_id:${world.H}`;
      return cb(null, ok({ message: m, mutation: { requestId: "rq1", replayed: false } }));
    }
    if (key === "inbox") {
      const rows = world.inbox(n);
      ev.push(`inbox:${Array.isArray(rows) && rows.some((r) => r?.handled === true)}`);
      return cb(null, ok({ messages: rows }));
    }
    if (key === "run") {
      ev.push("run");
      if (world.runShowAnswer) return cb(null, world.runShowAnswer);
      return cb(null, ok({ run: { id: world.runId, objective: MARK, coordinator_handle: world.handle, consumer_generation: world.gen, legacy: 0, created_at: world.created, updated_at: world.updated } }));
    }
    cb(new Error("unexpected command"), "");
  };
  const orca = makeOrca({ cli: "orca", exec });
  const fetchImpl = async () => {
    ev.push("receipt");
    return fetchAnswer();
  };
  const calls = [];
  const wake = makeWakeReceipter({ api: "https://pot.example", tenant: "acme-pot", identity: () => ({ hostAgentId: HOST, key: KEY }), fetchImpl: async (u, i) => { calls.push(JSON.parse(i.body)); return fetchImpl(); }, sleep: async () => {} });
  const seat = new BotSeat({
    spec: { seat: "helper", mupot_agent_id: AGENT, delivery_kind: "bot", bot_id: BOT, inbox_mode: "attached", ...spec },
    fleet: "f", live: true, orca, registry: { lookup: () => null },
    receipt: (k, x) => receipts.push({ k, ...x }), setCursor: (a, s) => (cursors[a] = s), log: (l) => logs.push(l), wake, wakeLookMs: 5_000,
    clock: () => now,
    perf: () => now - T0 - stepped,
    sleep: async (ms) => { now += ms; },
    setTimer: (fn, ms) => { const t = { fn, at: now + ms }; timers.push(t); return t; },
    clearTimer: (t) => { const i = timers.indexOf(t); if (i >= 0) timers.splice(i, 1); },
  });
  const advance = async (ms) => {
    now += ms;
    for (const t of timers.filter((x) => x.at <= now)) { timers.splice(timers.indexOf(t), 1); t.fn(); }
    await seat.chain;
    await wake.drain();
  };
  const go = async (...h) => { seat.onHints(h); await seat.chain; await wake.drain(); };
  const afterSend = () => cmds.slice(cmds.indexOf("send") + 1);
  return { seat, orca, world, cmds, ev, sends, logs, receipts, cursors, calls, wake, go, advance, afterSend, count, now: () => now, setNow: (t) => (now = t), step: (ms) => { now += ms; stepped += ms; } };
}

const noReceipt = (r, why) => {
  assert.equal(r.calls.length, 0, `no receipt: ${why}`);
  assert.ok(!r.ev.includes("receipt"), why);
  assert.equal(r.sends.length, 1, "the mail went out once, whatever the proof says");
  assert.equal(r.cursors[AGENT], 4, "the cursor moved");
  assert.ok(r.logs.some((l) => /wake test not confirmed/.test(l)), `a log line: ${why}`);
  assert.ok(!r.logs.filter((l) => /wake test/.test(l)).join("\n").match(/msg_1|run_1|chat-home|wprf_|SECRET/), "no ids and no text in the wake log lines");
};

// ---- the good case ---------------------------------------------------------------------------

test("taken by the same Home chat, run unchanged: exactly one confirmation, sent after `handled` was seen", async () => {
  const r = rig();
  await r.go(testHint(4));
  assert.equal(r.calls.length, 1);
  assert.deepEqual(r.ev, ["chats", "show", "send", "chats", "inbox:false", "inbox:true", "chats", "run", "receipt"]);
  const iSend = r.ev.indexOf("send"), iHandled = r.ev.indexOf("inbox:true"), iReceipt = r.ev.indexOf("receipt");
  assert.ok(iSend > 0 && iHandled > iSend && iReceipt > iHandled, r.ev.join(","));
  assert.deepEqual(r.ev.slice(iHandled + 1, iReceipt), ["chats", "run"], "both reads come after the taking, the chat first");
  assert.equal(r.ev.filter((e) => e === "receipt").length, 1);
  assert.ok(r.logs.includes("helper: wake test confirmed"));
  assert.equal(r.cursors[AGENT], 4);
});

test("the mail itself is untouched: same arguments in the same order, no --chat, one send", async () => {
  const r = rig();
  await r.go(testHint(4));
  const plain = rig();
  await plain.go(hint(4));
  const names = (a) => a.filter((x) => x.startsWith("--"));
  assert.deepEqual(names(r.sends[0]), names(plain.sends[0]));
  assert.deepEqual(names(r.sends[0]), ["--from", "--to", "--type", "--subject", "--body", "--full", "--json"]);
  assert.equal(r.sends[0][r.sends[0].indexOf("--to") + 1], `bot:${BOT}`);
  assert.equal(r.sends[0][r.sends[0].indexOf("--from") + 1], "mupot-seatlink");
  assert.ok(!r.sends[0].includes("--chat"));
  const { subject } = formatBotNotice("helper", AGENT, { count: 1, minSeq: 4, maxSeq: 4, ids: ["msg-4"], overflow: 0, dispatches: 0 }, [testHint(4)]);
  assert.equal(r.sends[0][r.sends[0].indexOf("--subject") + 1], subject);
});

// ---- the Home chat changes --------------------------------------------------------------------

test("the Home chat is replaced between the look and the mail: none", async () => {
  const r = rig({ hooks: { send: (n, w) => { w.H = "chat-new"; w.gen = 2; w.updated = iso(T0 + 200); } } });
  await r.go(testHint(4));
  noReceipt(r, "replaced between look and mail");
});

test("the Home chat is replaced between the mail and the taking: none", async () => {
  const r = rig({ hooks: { inbox: (n, w) => { if (n === 1) { w.H = "chat-new"; w.gen = 2; w.updated = iso(T0 + 1_000); } } } });
  await r.go(testHint(4));
  noReceipt(r, "replaced after the mail");
});

test("only the Home chat id differs (the run looks unchanged): none; the id is checked by itself", async () => {
  const r = rig({ hooks: { inbox: (n, w) => { if (n === 1) w.H = "chat-new"; } } });
  await r.go(testHint(4));
  noReceipt(r, "another Home id");
});

test("replaced and changed back to the same chat: the ids are equal, only the run shows it: none", async () => {
  const r = rig({ hooks: { inbox: (n, w) => { if (n === 1) { w.gen = 3; w.updated = iso(T0 + 1_500); } } } });
  await r.go(testHint(4));
  noReceipt(r, "back to H");
  assert.ok(r.afterSend().includes("chats"), "the chat was read and was the same");
});

test("a dropped mail (handled is true, the run changed hands): none", async () => {
  const r = rig({ world: { inbox: () => [{ id: "msg_1", type: "handoff", to: "run:run_1", handled: true }] }, hooks: { send: (n, w) => { w.gen = 2; w.updated = iso(T0 + 100); } } });
  await r.go(testHint(4));
  noReceipt(r, "dropped");
});

test("run times: a change in the 2 seconds before T0 is too close: none; 2 seconds before or earlier, a run this mail created, and an old change: confirmed", async () => {
  // updated in the very second of T0 (10:00:10) after generation 2: it may have moved after the look
  const same = rig({ world: { gen: 2, created: "2026-01-01T09:00:00Z", updated: "2026-01-01T10:00:10Z" } });
  await same.go(testHint(4));
  noReceipt(same, "same second");
  const near = rig({ world: { gen: 2, updated: "2026-01-01T10:00:09Z" } });
  await near.go(testHint(4));
  noReceipt(near, "one second before the second of T0 is too close");
  const earlier = rig({ world: { gen: 2, updated: "2026-01-01T10:00:08Z" } });
  await earlier.go(testHint(4));
  assert.equal(earlier.calls.length, 1, "two seconds before is enough");
  const created = rig({ world: { gen: 1, created: "2026-01-01T10:00:10Z", updated: "2026-01-01T10:00:10Z" } });
  await created.go(testHint(4));
  assert.equal(created.calls.length, 1, "a run this very mail created, generation 1, never changed hands");
  const old = rig({ world: { gen: 7, created: "2025-12-01T00:00:00Z", updated: "2025-12-24T08:00:00Z" } });
  await old.go(testHint(4));
  assert.equal(old.calls.length, 1, "a run that changed hands long ago");
  const later = rig({ world: { gen: 2, updated: "2026-01-01T10:00:11Z" } });
  await later.go(testHint(4));
  noReceipt(later, "after T0");
  const odd = rig({ world: { gen: 1, created: "2026-01-01T09:00:00Z", updated: "2026-01-01T10:00:10Z" } });
  await odd.go(testHint(4));
  noReceipt(odd, "generation 1 but updated after creation, in T0's second");
});

// ---- the answers of Orca ----------------------------------------------------------------------

test("the inbox row is not exactly M for exactly R, handled === true: none, within the question limit", async () => {
  const row = (extra = {}) => ({ id: "msg_1", type: "handoff", to: "run:run_1", handled: true, ...extra });
  const worlds = {
    missing: () => [],
    other: () => [row({ id: "msg_2" })],
    twice: () => [row(), row()],
    otherTo: () => [row({ to: "run:run_2" })],
    stringHandled: () => [row({ handled: "true" })],
    notAList: () => "x",
    neverHandled: () => [row({ handled: false })],
  };
  for (const [name, inbox] of Object.entries(worlds)) {
    const r = rig({ cmdMs: 100, world: { inbox } });
    await r.go(testHint(4));
    noReceipt(r, name);
    assert.ok(r.afterSend().length <= SAME_CHAT_QUESTIONS, `${name}: ${r.afterSend().length} questions`);
    assert.ok(!r.afterSend().includes("run"), `${name}: the run is not asked before the taking`);
  }
});

test("never handled: at most 15 questions, 250 ms apart, and it ends within 10 seconds of the mail", async () => {
  const r = rig({ cmdMs: 100, world: { inbox: () => [{ id: "msg_1", to: "run:run_1", handled: false }] } });
  const t = [];
  r.seat.sleep = async (ms) => { assert.equal(ms, 250); t.push(r.now()); r.setNow(r.now() + ms); };
  await r.go(testHint(4));
  noReceipt(r, "never handled");
  assert.ok(r.count.inbox <= SAME_CHAT_QUESTIONS - 2 && r.count.inbox >= 12, `inbox asked ${r.count.inbox} times`);
  assert.ok(r.afterSend().length <= SAME_CHAT_QUESTIONS);
  assert.ok(r.now() - T0 <= 10_000 + 600 + 1_000, "ended on time");
});

test("handled after 10 seconds: none, and nothing is asked after the deadline", async () => {
  const r = rig({ cmdMs: 2_000, world: { inbox: (n) => [{ id: "msg_1", to: "run:run_1", handled: n >= 5 }] } });
  await r.go(testHint(4));
  noReceipt(r, "too late");
  assert.ok(r.logs.some((l) => /did not say in time/.test(l)));
  assert.ok(!r.afterSend().includes("run"));
  assert.equal(SAME_CHAT_MS, 10_000);
});

test("an error or an odd answer of any command after the mail: none", async () => {
  const fail = { fail: true };
  const cases = {
    inboxError: { hooks: { inbox: () => fail } },
    inboxJunk: { hooks: { inbox: () => ({ raw: "not json" }) } },
    runError: { hooks: { run: () => fail } },
    runNoRun: { world: { runShowAnswer: JSON.stringify({ ok: true, result: {} }) } },
    runOtherId: { world: { runShowAnswer: JSON.stringify({ ok: true, result: { run: { id: "run_2", consumer_generation: 1, created_at: "2026-01-01T09:00:00Z", updated_at: "2026-01-01T09:00:00Z" } } }) } },
    genString: { world: { gen: "1" } },
    genZero: { world: { gen: 0 } },
    badTime: { world: { created: "yesterday", updated: "yesterday" } },
    fractionTime: { world: { gen: 2, updated: "2026-01-01T09:00:00.5Z" } },
    chatsError: { hooks: { chats: (n) => (n >= 3 ? fail : undefined) } },
    chatsTwoHomes: { hooks: { chats: (n, w) => { if (n >= 3) w.chats = [{ id: "chat-home", home: true, homeOf: "owner", closed: false }, { id: "chat-b", home: true, homeOf: "owner", closed: false }]; } } },
    chatsClosed: { hooks: { chats: (n, w) => { if (n >= 3) w.chats = [{ id: "chat-home", home: true, homeOf: "owner", closed: true }]; } } },
    chatsNoHome: { hooks: { chats: (n, w) => { if (n >= 3) w.chats = [{ id: "chat-home", home: false, homeOf: "owner", closed: false }]; } } },
    chatsNotClosedField: { hooks: { chats: (n, w) => { if (n >= 3) w.chats = [{ id: "chat-home", home: true, homeOf: "owner" }]; } } },
    firstLookError: { hooks: { chats: (n) => (n === 2 ? fail : undefined) } },
    firstLookTwoHomes: { hooks: { chats: (n, w) => { if (n === 2) w.chats = [{ id: "chat-home", home: true, homeOf: "owner", closed: false }, { id: "chat-b", home: true, homeOf: "owner", closed: false }]; } } },
    firstLookClosed: { hooks: { chats: (n, w) => { if (n === 2) w.chats = [{ id: "chat-home", home: true, homeOf: "owner", closed: true }]; } } },
    firstLookNoHome: { hooks: { chats: (n, w) => { if (n === 2) w.chats = [{ id: "chat-home", home: false, homeOf: "owner", closed: false }]; } } },
    firstLookNotClosedField: { hooks: { chats: (n, w) => { if (n === 2) w.chats = [{ id: "chat-home", home: true, homeOf: "owner" }]; } } },
  };
  for (const [name, c] of Object.entries(cases)) {
    const r = rig(c);
    await r.go(testHint(4));
    noReceipt(r, name);
    assert.ok(r.afterSend().length <= SAME_CHAT_QUESTIONS, name);
  }
});

test("the answer to the mail does not name the run, or run_id and to_handle disagree: none, and no question at all after it", async () => {
  for (const [name, w] of Object.entries({ omitRun: { omitRun: true }, disagree: { toHandle: "run:run_2" }, handleNotRun: { toHandle: "bot:x" } })) {
    const r = rig({ world: w });
    await r.go(testHint(4));
    noReceipt(r, name);
    assert.deepEqual(r.afterSend(), [], name);
  }
});

// ---- the look before the mail ------------------------------------------------------------------

test("no Home, two Homes, a closed Home, busy, unreadable: none at the look, and not one question after the mail", async () => {
  const home = { id: "chat-home", home: true, homeOf: "owner", closed: false };
  const cases = {
    noHome: { chats: [{ ...home, home: false }] },
    twoHomes: { chats: [home, { ...home, id: "b" }] },
    closedHome: { chats: [{ ...home, closed: true }] },
    noClosedField: { chats: [{ id: "chat-home", home: true, homeOf: "owner" }] },
    busy: { state: "working" },
    blocked: { state: "blocked" },
    unreadable: { agentShowError: true },
    odd: { state: "sleeping" },
    terminal: { kind: "terminal" },
    noKind: { kind: undefined },
    placeTerminal: { placeKind: "terminal" },
    placeNoKind: { placeKind: undefined },
  };
  for (const [name, w] of Object.entries(cases)) {
    const r = rig({ world: w });
    await r.go(testHint(4));
    noReceipt(r, name);
    assert.deepEqual(r.afterSend(), [], `${name}: no question after the mail`);
  }
});

test("a batch without a wake test: no extra Orca call before or after the mail", async () => {
  const r = rig();
  await r.go(hint(1), hint(2));
  assert.deepEqual(r.cmds, ["send"]);
  assert.equal(r.calls.length, 0);
  assert.ok(!r.logs.some((l) => /wake test/.test(l)));
});

test("a test hint above another seat's idle look: a hint that only looks like a test is ordinary mail", async () => {
  const r = rig();
  await r.go(hint(1, { from_agent: "someone", request_id: `wake-proof:${PROOF}` }));
  assert.deepEqual(r.cmds, ["send"]);
});

// ---- nothing is held back or sent twice ----------------------------------------------------------

test("a mixed batch, and mail that arrives during the proof: every message goes out once at its normal time, cursor and notified receipt are there while the proof runs", async () => {
  let during = null;
  const r = rig({ hooks: { inbox: (n) => {
    if (n !== 1) return undefined;
    during = { cursor: r.cursors[AGENT], notified: r.receipts.filter((x) => x.k === "notified").length, receipts: r.calls.length, sends: r.sends.length };
    r.seat.onHints([hint(9)]);
    return undefined;
  } } });
  await r.go(hint(3), testHint(4));
  assert.deepEqual(during, { cursor: 4, notified: 1, receipts: 0, sends: 1 }, "set before the proof finished");
  assert.equal(r.sends.length, 1, "the later mail waits for the window");
  assert.equal(r.calls.length, 1);
  assert.equal(r.seat.queue.size, 1);
  const first = r.sends[0];
  assert.match(first[first.indexOf("--body") + 1], /msg-3/);
  await r.advance(60_000);
  assert.equal(r.sends.length, 2, "the next notice goes out at its normal time");
  assert.match(r.sends[1][r.sends[1].indexOf("--body") + 1], /msg-9/);
  assert.equal(r.cursors[AGENT], 9);
  assert.equal(r.calls.length, 1, "and no second receipt");
  assert.equal(r.sends.filter((s) => s.join(" ").includes("msg-4")).length, 1, "the test message was announced once");
  assert.deepEqual(r.sends.map((s) => s.filter((x) => x.startsWith("--")).join(" ")), [first.filter((x) => x.startsWith("--")).join(" "), first.filter((x) => x.startsWith("--")).join(" ")]);
});

test("the receipt of the test comes only after the notified receipt and the cursor, whatever the proof takes", async () => {
  let at = null;
  const r = rig({ fetchAnswer: () => { at = { cursor: r.cursors[AGENT], notified: r.receipts.some((x) => x.k === "notified") }; return json(200, {}); } });
  await r.go(testHint(4));
  assert.deepEqual(at, { cursor: 4, notified: true });
});

test("a refused mail: no question after it, the batch stays pending", async () => {
  const r = rig({ world: { sendAnswer: JSON.stringify({ ok: false, error: { code: "refused", message: "no" } }) } });
  await r.go(testHint(4));
  assert.deepEqual(r.afterSend(), []);
  assert.equal(r.calls.length, 0);
  assert.equal(r.seat.queue.size, 1);
  assert.equal(r.cursors[AGENT], undefined);
});

test("the agent's answer reaches the server before the confirmation (409): one log line, no repeat, no further effect", async () => {
  const r = rig({ fetchAnswer: () => json(409, { detail: "wake_test_over" }) });
  await r.go(testHint(4));
  assert.equal(r.calls.length, 1, "no repeat");
  const lines = r.logs.filter((l) => /wake test/.test(l));
  assert.deepEqual(lines, ["helper: wake test not confirmed: the server refused it (HTTP 409)"]);
  assert.equal(r.sends.length, 1);
  assert.equal(r.cursors[AGENT], 4);
  await r.go(testHint(9)); // the same proof id again: still nothing
  assert.equal(r.calls.length, 1);
});

// ---- stop -----------------------------------------------------------------------------------------

test("stop during the wait for the taking: no confirmation, no further question", async () => {
  const r = rig({ hooks: { inbox: (n) => { if (n === 1) r.seat.stop(); } } });
  await r.go(testHint(4));
  assert.equal(r.calls.length, 0);
  assert.equal(r.count.inbox, 1);
  assert.ok(!r.cmds.includes("run"));
  assert.equal(r.sends.length, 1);
  assert.equal(r.cursors[AGENT], 4, "the mail that went out is still counted");
});

test("stop during the two reads after the taking: no confirmation", async () => {
  const r = rig({ hooks: { run: () => { r.seat.stop(); } } });
  await r.go(testHint(4));
  assert.equal(r.calls.length, 0);
  assert.ok(r.cmds.includes("run"));
  assert.ok(!r.logs.some((l) => /wake test/.test(l)), "a stopped service says nothing more about the test");
});

test("a proof that was good but the service has stopped by then: no receipt is started", async () => {
  const logs = [], calls = [];
  const wake = makeWakeReceipter({ api: "https://pot.example", tenant: "acme-pot", identity: () => ({ hostAgentId: HOST, key: KEY }), fetchImpl: async (u, i) => { calls.push(i); return json(200, {}); }, sleep: async () => {} });
  let stopped = false;
  await wake.confirm({ seat: "s", agentId: AGENT, tests: [{ proofId: PROOF, messageId: "m", seq: 1 }], idle: true, wait: async () => { stopped = true; return { ok: true }; }, canceled: () => stopped, log: (l) => logs.push(l) });
  assert.equal(calls.length, 0);
  assert.deepEqual(logs, []);
});

test("the two reads after the taking take too long: none", async () => {
  const r = rig({ hooks: { run: () => { r.setNow(r.now() + 11_000); } } });
  await r.go(testHint(4));
  noReceipt(r, "late reads");
  assert.ok(r.logs.some((l) => /did not say in time/.test(l)));
});

test("stop while a question is out and never answers: the proof ends at once, nothing is left waiting, no confirmation", async () => {
  const r = rig({ hooks: { inbox: () => HANG } });
  r.seat.onHints([testHint(4)]);
  await r.seat.chain;
  await new Promise((x) => setImmediate(x)); // the look right after the mail answers first
  assert.equal(r.count.inbox, 1);
  let drained = false;
  const d = r.wake.drain().then(() => (drained = true));
  await new Promise((x) => setTimeout(x, 20));
  assert.equal(drained, false, "still waiting for the answer");
  r.seat.stop();
  await Promise.race([d, new Promise((_, rej) => setTimeout(() => rej(new Error("stop left the proof waiting")), 1000))]);
  assert.equal(r.calls.length, 0);
  assert.equal(r.count.inbox, 1);
});

test("the stop of a seat while the look is still going: no mail, no question", async () => {
  const r = rig({ hooks: { show: () => { r.seat.stop(); } } });
  await r.go(testHint(4));
  assert.deepEqual(r.cmds.filter((c) => c === "send" || c === "inbox" || c === "run"), []);
});

test("the end of the wait in stop(): a receipt that never ends does not hold the stop longer than STOP_WAIT_MS", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const wake = makeWakeReceipter({ api: "https://pot.example", tenant: "acme-pot", identity: () => ({ hostAgentId: HOST, key: KEY }), fetchImpl: () => new Promise(() => {}), sleep: async () => {}, signalFor: () => new AbortController().signal });
    wake.confirm({ seat: "s", agentId: AGENT, tests: [{ proofId: PROOF, messageId: "m", seq: 1 }], idle: true, log: () => {} });
    let done = false;
    const p = wake.drainFor().then(() => (done = true));
    for (let i = 0; i < 5; i++) await Promise.resolve();
    mock.timers.tick(STOP_WAIT_MS - 1);
    for (let i = 0; i < 5; i++) await Promise.resolve();
    assert.equal(done, false, "not before the 2 seconds");
    mock.timers.tick(1);
    await p;
    assert.equal(done, true, "and at the 2 seconds");
    assert.equal(STOP_WAIT_MS, 2000);
  } finally {
    mock.timers.reset();
  }
});

// ---- a chat the seat names: never confirmed, Orca is not asked ----------------------------------------

const NAMED = "helper: wake test not confirmed: this seat names its own chat; only a bot that follows its Home chat can be confirmed";

test("a seat that names its own chat (bot_chat, orca_session_id): the mail as ever, not one question to Orca, one log line", async () => {
  for (const [name, spec] of Object.entries({
    botChat: { bot_chat: "chat_9" },
    session: { delivery_kind: "mail", mail_to: "orca_session_id:chat_7", bot_id: undefined },
  })) {
    const r = rig({ spec });
    await r.go(testHint(4));
    assert.deepEqual(r.cmds, ["send"], name);
    assert.equal(r.calls.length, 0, name);
    assert.equal(r.cursors[AGENT], 4, name);
    assert.equal(r.receipts.filter((x) => x.k === "notified").length, 1, name);
    assert.deepEqual(r.logs.filter((l) => /wake test/.test(l)), [NAMED], name);
    const plain = rig({ spec });
    await plain.go(hint(4));
    const flags = (a) => a.filter((x) => x.startsWith("--") || x === "chat_9" || x === "orca_session_id:chat_7");
    assert.deepEqual(flags(r.sends[0]), flags(plain.sends[0]), name);
    assert.ok(!plain.logs.some((l) => /wake test/.test(l)), name);
  }
});

test("a seat that names its own chat, the mail refused: no line about the test", async () => {
  const r = rig({ spec: { bot_chat: "chat_9" }, world: { sendAnswer: JSON.stringify({ ok: false, error: { code: "refused", message: "no" } }) } });
  await r.go(testHint(4));
  assert.ok(!r.logs.some((l) => /wake test/.test(l)));
});

test("a mail seat to a bot: follows the Home chat like a bot seat", async () => {
  const spec = { delivery_kind: "mail", mail_to: `bot:${BOT}`, bot_id: undefined };
  const r = rig({ spec });
  await r.go(testHint(4));
  assert.equal(r.calls.length, 1);
  assert.equal(r.cmds.filter((c) => c === "chats").length, 3);
});

test("a remote bot: no confirmation and no question, as before", async () => {
  const r = rig({ spec: { bot_id: undefined, bot_name: "remote-helper", bot_on: "envx", bot_from: "orca_session_id:abc" } });
  await r.go(testHint(4));
  assert.deepEqual(r.cmds, ["send"]);
  assert.equal(r.calls.length, 0);
});

// ---- the correction round: owner, clocks, log words, stop, counting --------------------------------------

test("coordinator_handle: null (a chat) confirms; a string (a terminal window) or a missing field does not", async () => {
  const chat = rig({ world: { gen: 2, handle: null, updated: "2026-01-01T09:00:00Z" } });
  await chat.go(testHint(4));
  assert.equal(chat.calls.length, 1, "null: the run belongs to a chat");
  const terminal = rig({ world: { handle: "term_made_up" } });
  await terminal.go(testHint(4));
  noReceipt(terminal, "a string");
  const missing = rig({ world: { handle: undefined } });
  await missing.go(testHint(4));
  noReceipt(missing, "no field");
  const odd = rig({ world: { handle: 0 } });
  await odd.go(testHint(4));
  noReceipt(odd, "not null");
});

test("updated_at 0, 1 and 2 whole seconds before the second of T0: only 2 confirms (a run that never moved at any time)", async () => {
  for (const [sec, want] of [["10", 0], ["09", 0], ["08", 1]]) {
    const r = rig({ world: { gen: 2, updated: `2026-01-01T10:00:${sec}Z` } });
    await r.go(testHint(4));
    assert.equal(r.calls.length, want, `updated :${sec}`);
    if (!want) noReceipt(r, `updated :${sec}`);
  }
  const never = rig({ world: { gen: 1, created: "2026-01-01T10:00:10Z", updated: "2026-01-01T10:00:10Z" } });
  await never.go(testHint(4));
  assert.equal(never.calls.length, 1, "never moved: allowed at any time");
});

test("the wall clock stepped back or forward by 2 seconds during the proof: none; a step of half a second is fine", async () => {
  for (const ms of [-2_000, 2_000]) {
    const r = rig({ hooks: { inbox: (n) => { if (n === 1) r.step(ms); } } });
    await r.go(testHint(4));
    noReceipt(r, `step ${ms}`);
    assert.ok(r.logs.some((l) => /clock changed meanwhile/.test(l)), `step ${ms}`);
  }
  const small = rig({ hooks: { inbox: (n) => { if (n === 1) small.step(500); } } });
  await small.go(testHint(4));
  assert.equal(small.calls.length, 1, "within 1 second");
});

test("log words: a readable answer with another or a closed chat says `changed meanwhile`; an unreadable one says `could not be read again`", async () => {
  const changed = /Home chat changed meanwhile/, unread = /Home chat could not be read again/;
  const home = (extra = {}) => ({ id: "chat-home", home: true, homeOf: "owner", closed: false, ...extra });
  const raw = (v) => JSON.stringify({ ok: true, result: v });
  const cases = [
    ["another chat", { inbox: (n, w) => { if (n === 1) w.H = "chat-new"; } }, changed],
    ["closed", { inbox: (n, w) => { if (n === 1) w.chats = [home({ closed: true })]; } }, changed],
    ["no Home", { inbox: (n, w) => { if (n === 1) w.chats = [{ id: "chat-x", home: false, homeOf: "owner", closed: false }]; } }, unread],
    ["two Homes", { inbox: (n, w) => { if (n === 1) w.chats = [home(), home({ id: "chat-2" })]; } }, unread],
    ["no list", { chats: (n) => (n >= 3 ? { raw: raw({ chats: "x" }) } : undefined) }, unread],
    ["unreadable", { chats: (n) => (n >= 3 ? { raw: "not json" } : undefined) }, unread],
    ["error", { chats: (n) => (n >= 3 ? { fail: true } : undefined) }, unread],
    ["first look: no list", { chats: (n) => (n === 2 ? { raw: raw({ chats: "x" }) } : undefined) }, unread],
    ["first look: unreadable", { chats: (n) => (n === 2 ? { raw: "not json" } : undefined) }, unread],
    ["first look: error", { chats: (n) => (n === 2 ? { fail: true } : undefined) }, unread],
  ];
  for (const [name, hooks, want] of cases) {
    const r = rig({ hooks });
    await r.go(testHint(4));
    noReceipt(r, name);
    const line = r.logs.filter((l) => /wake test not confirmed/.test(l)).join("\n");
    assert.match(line, want, name);
    assert.doesNotMatch(line, want === changed ? unread : changed, name);
  }
});

// A real executable `orca`: the command named by HANG (its n-th call) writes its pid and never answers.
function hangingOrca(dir, hang, n) {
  const cli = path.join(dir, "orca");
  fs.writeFileSync(cli, `#!/usr/bin/env node
const fs = require("node:fs");
const a = process.argv.slice(2);
const ok = (result) => console.log(JSON.stringify({ ok: true, result }));
const k = a.slice(0, 2).join(" ");
const f = ${JSON.stringify(dir)} + "/count-" + k.replace(" ", "_");
const c = (fs.existsSync(f) ? Number(fs.readFileSync(f, "utf8")) : 0) + 1;
fs.writeFileSync(f, String(c));
if (k === ${JSON.stringify(hang)} && c === ${n}) { fs.writeFileSync(${JSON.stringify(dir)} + "/pid", String(process.pid)); setInterval(() => {}, 1000); }
else if (k === "bot chats") ok({ chats: [{ id: "chat-home", home: true, homeOf: "owner", closed: false }] });
else if (k === "agent show") ok({ orcaSessionId: a[2], kind: "chat", places: [{ orcaSessionId: a[2], kind: "chat", state: "done" }] });
else if (k === "orchestration send") ok({ message: { id: "msg_7", run_id: "run_7", to_handle: "run:run_7", from_handle: "mupot-seatlink" }, mutation: { requestId: "rq" } });
else if (k === "orchestration inbox") ok({ messages: [{ id: "msg_7", to: "run:run_7", handled: true }] });
else if (k === "orchestration run-show") ok({ run: { id: "run_7", coordinator_handle: null, consumer_generation: 1, created_at: "2020-01-01T10:00:00Z", updated_at: "2020-01-01T10:00:00Z" } });
else process.exit(1);
`, { mode: 0o755 });
  return cli;
}

for (const [name, hang, n] of [
  ["look right after the mail (`bot chats`)", "bot chats", 2],
  ["inbox question (`orchestration inbox`)", "orchestration inbox", 1],
  ["look after the taking (`bot chats`)", "bot chats", 3],
  ["question about the run (`orchestration run-show`)", "orchestration run-show", 1],
]) {
  test(`stop during the ${name}: the real orca program is ended, not only ignored`, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "same-chat-"));
    try {
      const cli = hangingOrca(dir, hang, n);
      const calls = [];
      const wake = makeWakeReceipter({ api: "https://pot.example", tenant: "acme-pot", identity: () => ({ hostAgentId: HOST, key: KEY }), fetchImpl: async (u, i) => { calls.push(i); return json(200, {}); }, sleep: async () => {} });
      const seat = new BotSeat({
        spec: { seat: "helper", mupot_agent_id: AGENT, delivery_kind: "bot", bot_id: BOT, inbox_mode: "attached" },
        fleet: "f", live: true, orca: makeOrca({ cli }), registry: { lookup: () => null }, receipt: () => {}, setCursor: () => {}, log: () => {}, wake,
      });
      seat.onHints([testHint(4)]);
      const pidFile = path.join(dir, "pid");
      for (let i = 0; i < 100 && !fs.existsSync(pidFile); i++) await new Promise((x) => setTimeout(x, 50));
      assert.ok(fs.existsSync(pidFile), "the question started");
      const pid = Number(fs.readFileSync(pidFile, "utf8"));
      seat.stop();
      let alive = true;
      for (let i = 0; i < 40 && alive; i++) {
        try { process.kill(pid, 0); await new Promise((x) => setTimeout(x, 50)); } catch { alive = false; }
      }
      assert.equal(alive, false, "the child process ended within 2 seconds of stop()");
      await seat.chain;
      await wake.drain();
      assert.equal(calls.length, 0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}

test("15 questions after the mail at the most: one look, up to 12 inbox questions, the chat and the run", async () => {
  const row = (n) => ({ world: { inbox: (i) => [{ id: "msg_1", to: "run:run_1", handled: i >= n }] }, cmdMs: 10 });
  const last = rig(row(12));
  await last.go(testHint(4));
  assert.equal(last.calls.length, 1, last.logs.join("\n"));
  assert.equal(last.afterSend().length, SAME_CHAT_QUESTIONS);
  const over = rig(row(13));
  await over.go(testHint(4));
  noReceipt(over, "a 13th inbox question would not leave room for the reads");
  assert.equal(over.count.inbox, 12);
});

// ---- the order of the two looks, and a Home chat that is changed back and forth ------------------------

test("the order of the questions: one look before the first inbox question; after the taking the chat is answered before the run is asked", async () => {
  const r = rig({ later: true });
  r.seat.onHints([testHint(4)]);
  await r.seat.chain;
  await r.wake.drain();
  assert.equal(r.calls.length, 1, r.logs.join("\n"));
  const after = r.ev.slice(r.ev.indexOf("answer:send") + 1).filter((e) => /^(ask|answer):/.test(e));
  assert.deepEqual(after, ["chats", "inbox", "inbox", "chats", "run-show"].flatMap((c) => [`ask:${c}`, `answer:${c}`]));
});

const OLD_RUN = { gen: 1, created: "2026-01-01T09:00:00Z", updated: "2026-01-01T09:00:00Z", runId: "run_old" };
const oldChatTook = () => [{ id: "msg_1", to: "run:run_old", handled: true }];

test("another chat took the notice and the change back lands between the two reads after the taking: none", async () => {
  // The mail went to an older chat (its mailbox has not moved for long). The Home chat reads as the idle one again, and
  // Orca hands the mailbox over while the chat is being read: a run read before that answer would look untouched.
  const r = rig({ later: true, world: { ...OLD_RUN, inbox: oldChatTook }, hooks: { chats: (n, w) => { if (n === 3) { w.gen = 2; w.updated = iso(T0 + 2_000); } } } });
  r.seat.onHints([testHint(4)]);
  await r.seat.chain;
  await r.wake.drain();
  noReceipt(r, "moved during the reads");
});

test("the Home chat is another one only at the look right after the mail (the mailbox not handed over yet): none", async () => {
  const r = rig({ world: { ...OLD_RUN, inbox: oldChatTook }, hooks: { chats: (n, w) => { w.H = n === 2 ? "chat-old" : "chat-home"; } } });
  await r.go(testHint(4));
  noReceipt(r, "first look");
  assert.ok(r.logs.some((l) => /Home chat changed meanwhile/.test(l)));
  assert.ok(!r.afterSend().includes("inbox"), "no further question");
});

test("replaced and adopted back before the first look, between the looks, or after the taking: none", async () => {
  const back = (w) => { w.gen = 3; w.updated = iso(T0 + 1_500); };
  const cases = {
    beforeFirstLook: { send: (n, w) => back(w) },
    betweenTheLooks: { inbox: (n, w) => { if (n === 1) back(w); } },
    afterTheTaking: { chats: (n, w) => { if (n === 3) back(w); } },
  };
  for (const [name, hooks] of Object.entries(cases)) {
    const r = rig({ hooks });
    await r.go(testHint(4));
    noReceipt(r, name);
    assert.ok(r.logs.some((l) => /Home chat changed meanwhile/.test(l)), name);
  }
});

test("generation 2 with created_at equal to updated_at, in the second of T0: that is not a run that never moved: none", async () => {
  const r = rig({ world: { gen: 2, created: "2026-01-01T10:00:10Z", updated: "2026-01-01T10:00:10Z" } });
  await r.go(testHint(4));
  noReceipt(r, "generation 2");
});

// ---- shapes this code does not know -----------------------------------------------------------------

test("any field that is read, missing or of another type: no confirmation and one log line", async () => {
  const raw = (result) => JSON.stringify({ ok: true, result });
  const GONE = Symbol("gone");
  const set = (o, k, v) => { const c = { ...o }; if (v === GONE) delete c[k]; else c[k] = v; return c; };
  const home = { id: "chat-home", home: true, homeOf: "owner", closed: false };
  const other = { id: "chat-old", home: false, closed: true };
  const place = { orcaSessionId: "chat-home", kind: "chat", state: "done" };
  const shown = { orcaSessionId: "chat-home", kind: "chat", places: [place] };
  const message = { id: "msg_1", run_id: "run_1", to_handle: "run:run_1", from_handle: "mupot-seatlink" };
  const row = { id: "msg_1", to: "run:run_1", handled: true };
  const run = { id: "run_1", consumer_generation: 1, coordinator_handle: null, created_at: "2026-01-01T09:00:00Z", updated_at: "2026-01-01T09:00:00Z" };
  const at = (key, wanted, result) => ({ [key]: (n) => (wanted(n) ? { raw: raw(result) } : undefined) });
  const table = [];
  const add = (name, field, otherType, hooks) => {
    table.push([`${name}.${field} missing`, hooks(GONE)]);
    table.push([`${name}.${field} of another type`, hooks(otherType)]);
  };
  for (const n of [1, 2, 3]) {
    const when = (i) => i === n;
    add(`chats#${n}`, "chats", "x", (v) => at("chats", when, set({ chats: [home, other] }, "chats", v)));
    for (const [f, o] of [["id", 7], ["home", "true"], ["homeOf", 1], ["closed", "false"]]) add(`chats#${n} Home`, f, o, (v) => at("chats", when, { chats: [set(home, f, v), other] }));
    add(`chats#${n} other chat`, "home", "false", (v) => at("chats", when, { chats: [home, set(other, "home", v)] }));
  }
  for (const [f, o] of [["homeOf", 1], ["id", 7]]) add("chats second home entry", f, o, (v) => at("chats", (i) => i === 1, { chats: [home, set({ ...home, id: "b", homeOf: f === "id" ? "someone" : "owner" }, f, v)] }));
  table.push(["no message id, and an inbox row with none", { ...at("send", () => true, { message: set(message, "id", GONE) }), ...at("inbox", () => true, { messages: [{ ...row, id: null }] }) }]);
  for (const [f, o] of [["orcaSessionId", 7], ["kind", 7], ["places", "x"]]) add("agent show", f, o, (v) => at("show", () => true, set(shown, f, v)));
  for (const [f, o] of [["orcaSessionId", 7], ["kind", 7], ["state", 7]]) add("agent show place", f, o, (v) => at("show", () => true, { ...shown, places: [set(place, f, v)] }));
  add("send", "message", "x", (v) => at("send", () => true, set({ message }, "message", v)));
  for (const [f, o] of [["id", 7], ["run_id", 7], ["to_handle", 7]]) add("send message", f, o, (v) => at("send", () => true, { message: set(message, f, v) }));
  add("inbox", "messages", "x", (v) => at("inbox", () => true, set({ messages: [row] }, "messages", v)));
  for (const [f, o] of [["id", 7], ["to", 7], ["handled", 1]]) add("inbox row", f, o, (v) => at("inbox", () => true, { messages: [set(row, f, v)] }));
  add("run-show", "run", "x", (v) => at("run", () => true, set({ run }, "run", v)));
  for (const [f, o] of [["id", 7], ["consumer_generation", "1"], ["coordinator_handle", false], ["created_at", 7], ["updated_at", 7]]) add("run", f, o, (v) => at("run", () => true, { run: set(run, f, v) }));
  for (const address of ["run:run_2", "orca_session_id:chat-other", "bot:x", "term_1", ""]) {
    table.push([`send to_handle ${address || "empty"}`, at("send", () => true, { message: { ...message, to_handle: address } })]);
  }
  for (const [name, hooks] of table) {
    const r = rig({ cmdMs: 10, hooks });
    await r.go(testHint(4));
    assert.equal(r.calls.length, 0, name);
    const lines = r.logs.filter((l) => /wake test/.test(l));
    assert.equal(lines.length, 1, `${name}: ${r.logs.join(" | ")}`);
    assert.match(lines[0], /wake test not confirmed: /, name);
  }
  // the same shapes, untouched, confirm: each row of the table differs in one field only
  const good = rig({ cmdMs: 10, hooks: { ...at("chats", () => true, { chats: [home, other] }), ...at("show", () => true, shown), ...at("send", () => true, { message }), ...at("inbox", () => true, { messages: [row] }), ...at("run", () => true, { run }) } });
  await good.go(testHint(4));
  assert.equal(good.calls.length, 1, good.logs.join("\n"));
});

test("the bot's Home chat has no run yet (Orca addresses the chat itself): none, and the log says why in plain words", async () => {
  const r = rig({ world: { omitRun: true } });
  await r.go(testHint(4));
  noReceipt(r, "no run yet");
  assert.deepEqual(r.logs.filter((l) => /wake test/.test(l)), ["helper: wake test not confirmed: the bot's Home chat has no Orca run yet, so Orca addressed the mail to the chat itself; the notice went out, but this test cannot be confirmed"]);
  assert.deepEqual(r.afterSend(), []);
});

// ---- the stop signal and the time limit ------------------------------------------------------------

test("40 proofs leave no listener on the seat's stop signal", async () => {
  const r = rig({ cmdMs: 1, world: { inbox: () => [{ id: "msg_1", to: "run:run_1", handled: true }] } });
  const res = { runId: "run_1", toHandle: "run:run_1", messageId: "msg_1" };
  for (let i = 0; i < 40; i++) {
    const out = await r.seat.proveSameChat({ t0: r.now(), p0: r.now() - T0, chatId: "chat-home", res: i % 2 ? res : { ...res, toHandle: "x" }, acceptedAt: r.now() });
    assert.equal(out.ok, Boolean(i % 2), out.why);
  }
  assert.equal(getEventListeners(r.seat.ac.signal, "abort").length, 0);
});

test("the pause between two inbox questions never runs past the end of the time limit", async () => {
  const r = rig({ world: { inbox: () => [{ id: "msg_1", to: "run:run_1", handled: false }] } });
  const slept = [];
  r.seat.sameChatMs = 1_100; // the look right after the mail and the first inbox question take 500 ms each
  r.seat.sleep = async (ms) => { slept.push(ms); r.setNow(r.now() + ms); };
  await r.go(testHint(4));
  noReceipt(r, "time is up");
  assert.deepEqual(slept, [100]);
});

test("no question after the mail gets more time than is left of the 10 seconds, or more than 5 of them", async () => {
  const r = rig({ cmdMs: 2_000, world: { inbox: (n) => [{ id: "msg_1", to: "run:run_1", handled: n >= 2 }] } });
  const given = [];
  const ask = { chats: r.orca.botChats, inbox: r.orca.inboxRows, run: r.orca.runShow };
  const acceptedAt = T0 + 3 * 2_000; // the look (two commands) and the mail
  r.orca.botChats = (bot, ms, signal) => { if (ms !== undefined) given.push([r.now(), ms]); return ask.chats(bot, ms, signal); };
  r.orca.inboxRows = (h, o) => { given.push([r.now(), o.timeoutMs]); return ask.inbox(h, o); };
  r.orca.runShow = (id, o) => { given.push([r.now(), o.timeoutMs]); return ask.run(id, o); };
  await r.go(testHint(4));
  assert.equal(given.length >= 4, true, r.logs.join("\n"));
  for (const [at, ms] of given) assert.equal(ms, Math.min(5_000, acceptedAt + SAME_CHAT_MS - at), `asked at +${at - acceptedAt}`);
});

// ---- the wrappers ---------------------------------------------------------------------------------------

test("orca wrappers: inboxRows and runShow run the exact command lines, anonymous, 5 s, and keep only the named fields", async () => {
  const seen = [];
  const exec = (cli, args, opts, cb) => {
    seen.push({ args, opts });
    if (args[1] === "inbox") return cb(null, JSON.stringify({ ok: true, result: { messages: [{ id: "msg_1", type: "handoff", from: MARK, to: "run:run_1", subject: MARK, body: MARK, handled: false }] } }));
    return cb(null, JSON.stringify({ ok: true, result: { run: { id: "run_1", objective: MARK, coordinator_handle: "term_made_up", consumer_generation: 3, legacy: 0, created_at: "a", updated_at: "b" } } }));
  };
  const prev = process.env.ORCA_TERMINAL_HANDLE;
  process.env.ORCA_TERMINAL_HANDLE = "term_someone";
  try {
    const o = makeOrca({ cli: "orca", exec });
    const inbox = await o.inboxRows("run:run_1");
    const run = await o.runShow("run_1");
    assert.deepEqual(inbox, { messages: [{ id: "msg_1", to: "run:run_1", handled: false }] });
    assert.deepEqual(run, { id: "run_1", consumer_generation: 3, created_at: "a", updated_at: "b", coordinator_handle: "term_made_up" });
    assert.ok(!JSON.stringify([inbox, run]).includes(MARK));
    assert.deepEqual(seen[0].args, ["orchestration", "inbox", "--terminal", "run:run_1", "--limit", "20", "--json"]);
    assert.deepEqual(seen[1].args, ["orchestration", "run-show", "--id", "run_1", "--full", "--json"]);
    for (const s of seen) {
      assert.equal(s.opts.timeout, 5_000);
      assert.equal(s.opts.cwd, "/");
      assert.equal(s.opts.env.ORCA_TERMINAL_HANDLE, undefined);
    }
    await o.inboxRows("run:run_1", { timeoutMs: 1234 });
    assert.equal(seen[2].opts.timeout, 1234);
    const ac = new AbortController();
    await o.runShow("run_1", { signal: ac.signal });
    assert.equal(seen[3].opts.signal, ac.signal);
  } finally {
    if (prev === undefined) delete process.env.ORCA_TERMINAL_HANDLE; else process.env.ORCA_TERMINAL_HANDLE = prev;
  }
});

test("orca wrappers: a failed call or a broken answer never carries the text", async () => {
  for (const answer of [(cb) => cb(Object.assign(new Error(`x ${MARK}`), { code: 1 }), JSON.stringify({ ok: false, error: { code: "boom", message: `bad ${MARK}` } })), (cb) => cb(null, `{not json ${MARK}`), (cb) => cb(null, JSON.stringify({ ok: true, result: { messages: `x${MARK}`, run: MARK } }))]) {
    const o = makeOrca({ cli: "orca", exec: (c, a, op, cb) => answer(cb) });
    for (const call of [() => o.inboxRows("run:r"), () => o.runShow("r")]) {
      let out;
      try { out = JSON.stringify(await call()); } catch (e) { out = `${e.message} ${e.stack} ${JSON.stringify(e)}`; }
      assert.ok(!out.includes(MARK), out);
    }
  }
});

test("orca wrappers: agentShow passes kind (top and places), botChats passes closed, sendMail names the run", async () => {
  const exec = (cli, args, opts, cb) => {
    if (args[0] === "agent") return cb(null, JSON.stringify({ ok: true, result: { orcaSessionId: "s", kind: "chat", places: [{ orcaSessionId: "s", kind: "terminal", state: "done", title: MARK }] } }));
    if (args[0] === "bot") return cb(null, JSON.stringify({ ok: true, result: { chats: [{ id: "c", title: MARK, home: true, homeOf: "owner", closed: true }] } }));
    return cb(null, JSON.stringify({ ok: true, result: { message: { id: "msg_1", run_id: "run_1", to_handle: "run:run_1", from_handle: "mupot-seatlink" }, mutation: { requestId: "r" } } }));
  };
  const o = makeOrca({ cli: "orca", exec });
  assert.deepEqual(await o.agentShow("s"), { orcaSessionId: "s", kind: "chat", places: [{ orcaSessionId: "s", kind: "terminal", state: "done" }] });
  assert.deepEqual(await o.botChats("b"), { chats: [{ id: "c", home: true, homeOf: "owner", closed: true }] });
  const m = await o.sendMail({ to: `bot:${BOT}`, type: "handoff", subject: "s", body: "b", from: "mupot-seatlink" });
  assert.equal(m.runId, "run_1");
  assert.equal(m.toHandle, "run:run_1");
});

test("readSmall keeps a small buffer: one large chunk is neither copied nor kept (the kept buffer is at most 4096 bytes)", async () => {
  const realFrom = Buffer.from;
  const sizes = [];
  Buffer.from = function (...a) {
    const b = realFrom.apply(Buffer, a);
    if (a[0] instanceof Uint8Array) sizes.push(b.length);
    return b;
  };
  let text;
  try {
    const stream = new ReadableStream({ pull(c) { c.enqueue(new Uint8Array(1024 * 1024).fill(97)); }, cancel() {} });
    text = await readSmall(new Response(stream, { status: 409 }));
  } finally {
    Buffer.from = realFrom;
  }
  assert.equal(text.length, 4096);
  assert.ok(sizes.length > 0 && Math.max(...sizes) <= 4096, `largest copy ${Math.max(...sizes)} bytes`);
});

test("readSmall has no text() fallback: an answer without a reader is empty", async () => {
  let asked = false;
  assert.equal(await readSmall({ body: null, text: async () => { asked = true; return "x".repeat(10); } }), "");
  assert.equal(asked, false);
});

// ---- a real program, not a stand-in -------------------------------------------------------------------------

test("through a real executable `orca` that prints the shapes (every command once)", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "same-chat-"));
  const cli = path.join(dir, "orca");
  fs.writeFileSync(cli, `#!/usr/bin/env node
const a = process.argv.slice(2);
const ok = (result) => console.log(JSON.stringify({ ok: true, result }));
const k = a.slice(0, 2).join(" ");
if (k === "bot chats") ok({ chats: [{ id: "chat-home", title: "t", home: true, homeOf: "owner", closed: false }] });
else if (k === "agent show") ok({ orcaSessionId: a[2], kind: "chat", places: [{ orcaSessionId: a[2], kind: "chat", agent: "x", state: "done", title: "t", lastAssistantMessage: "m" }] });
else if (k === "orchestration send") ok({ message: { id: "msg_7", run_id: "run_7", to_handle: "run:run_7", from_handle: "mupot-seatlink", type: "handoff", created_at: "2020-01-01T10:00:00Z", delivered_at: null }, mutation: { requestId: "rq", replayed: false } });
else if (k === "orchestration inbox") ok({ messages: [{ id: "msg_7", type: "handoff", from: "f", to: "run:run_7", subject: "s", handled: true }] });
else if (k === "orchestration run-show") ok({ run: { id: "run_7", objective: "o", coordinator_handle: null, consumer_generation: 1, legacy: 0, created_at: "2020-01-01T10:00:00Z", updated_at: "2020-01-01T10:00:00Z" } });
else { console.log(JSON.stringify({ ok: false, error: { code: "unknown", message: "?" } })); process.exit(1); }
`, { mode: 0o755 });
  try {
    const logs = [], calls = [];
    const wake = makeWakeReceipter({ api: "https://pot.example", tenant: "acme-pot", identity: () => ({ hostAgentId: HOST, key: KEY }), fetchImpl: async (u, i) => { calls.push(JSON.parse(i.body)); return json(200, {}); }, sleep: async () => {} });
    const seat = new BotSeat({
      spec: { seat: "helper", mupot_agent_id: AGENT, delivery_kind: "bot", bot_id: BOT, inbox_mode: "attached" },
      fleet: "f", live: true, orca: makeOrca({ cli }), registry: { lookup: () => null },
      receipt: () => {}, setCursor: () => {}, log: (l) => logs.push(l), wake,
    });
    seat.onHints([testHint(4)]);
    await seat.chain;
    await wake.drain();
    assert.equal(calls.length, 1, logs.join("\n"));
    assert.ok(logs.includes("helper: wake test confirmed"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
