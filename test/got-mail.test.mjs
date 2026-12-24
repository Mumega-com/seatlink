// A wake test is confirmed only when the conversation of the chat that was idle shows the notice (lib/bot-seat.mjs,
// proveGotMail; lib/orca.mjs, chatGotMail). Every test here goes through the real wrappers: a fake `orca` program
// (an exec stand-in that prints the real shapes) answers `bot chats`, `agent show`, `orchestration send` and
// `agent read`, or a real executable does. The clock is fake: every command takes `cmdMs`, every pause advances it.
import { test, mock } from "node:test";
import { getEventListeners } from "node:events";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BotSeat, PROOF_MS, PROOF_PAUSE_MS, PROOF_QUESTIONS, formatBotNotice } from "../lib/bot-seat.mjs";
import { makeOrca } from "../lib/orca.mjs";
import { makeWakeReceipter, readSmall, STOP_WAIT_MS } from "../lib/wake-receipt.mjs";

const KEY = crypto.generateKeyPairSync("ed25519").privateKey;
const HOST = "11111111-1111-4111-8111-111111111111";
const AGENT = "22222222-2222-4222-8222-222222222222";
const BOT = "5eed0006-0000-4000-8000-000000000006";
const PROOF = "wprf_" + "ab12".repeat(8);
const hint = (seq, extra = {}) => ({ id: `msg-${seq}`, seq, from_agent: "alpha", kind: "message", request_id: `req-${seq}`, ...extra });
const testHint = (seq, proof = PROOF) => hint(seq, { from_agent: "mupot-onboarding", request_id: `wake-proof:${proof}` });
const MAIL = "msg_0123456789ab"; // the id Orca gives the notice
const MARK = "SECRET-TEXT-9f3"; // stands in every text of every fake conversation
const T0 = Date.parse("2026-01-01T10:00:10.300Z");
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const HANG = Symbol("hang");
const okOut = (result) => JSON.stringify({ ok: true, result });
const user = (text) => ({ kind: "message", role: "user", text });
// Orca's own delivery line, as it adds it to a mail it hands to a chat.
const line = (id = MAIL, { cmd = "orca", from = null } = {}) => `[Reply: ${cmd} orchestration reply --id ${id}${from ? ` --from ${from}` : ""} --body '...']`;
const notice = (id = MAIL) => user(`You have mail. ${MARK}\n${line(id)}\n${MARK}`);
const conversation = (sid, entries, extra = {}) => ({ orcaSessionId: sid, kind: "chat", agent: "x", source: "x", entries, limited: true, state: "working", ...extra });
const OTHERS = [user(MARK), { kind: "message", role: "assistant", text: MARK }, { kind: "tool", name: "t", state: "done" }];

function rig({ spec = {}, cmdMs = 500, world: w = {}, fetchAnswer = () => json(200, {}), hooks = {} } = {}) {
  let now = T0;
  const timers = [], cmds = [], ev = [], sends = [], reads = [], logs = [], receipts = [], cursors = {}, count = {};
  const world = {
    H: "chat-home", // the Home chat right now
    takes: null, // the chat that takes the mail; default: the Home chat when it is sent
    showsFrom: 1, // the n-th read from which the taking chat shows the notice
    state: "done",
    kind: "chat",
    message: { id: MAIL, run_id: "run_1", to_handle: "run:run_1", from_handle: "mupot-seatlink" },
    sendAnswer: null,
    read: null, // (chatId, n) => the whole `agent read` result
    chats: null,
    ...w,
  };
  let taker = null;
  const exec = (cli, args, opts, cb) => {
    const key = { "bot chats": "chats", "agent show": "show", "agent read": "read", "orchestration send": "send" }[`${args[0]} ${args[1]}`];
    cmds.push(key ?? args.join(" "));
    ev.push(key);
    count[key] = (count[key] ?? 0) + 1;
    now += cmdMs;
    const n = count[key];
    const hooked = hooks[key]?.(n, world);
    if (hooked === HANG) return; // never answers
    if (hooked && hooked.raw !== undefined) return cb(null, hooked.raw);
    if (hooked && hooked.fail) return cb(Object.assign(new Error(`boom ${MARK}`), { code: 1 }), JSON.stringify({ ok: false, error: { code: "boom", message: `bad ${MARK}` } }));
    if (key === "chats") return cb(null, okOut({ chats: world.chats ?? [{ id: world.H, title: MARK, home: true, homeOf: "owner", closed: false }] }));
    if (key === "show") return cb(null, okOut({ orcaSessionId: args[2], kind: world.kind, places: [{ orcaSessionId: args[2], kind: world.kind, state: world.state, title: MARK }] }));
    if (key === "send") {
      sends.push(args);
      if (world.sendAnswer) return cb(null, world.sendAnswer);
      const to = args[args.indexOf("--to") + 1];
      taker = world.takes ?? (args.includes("--chat") ? args[args.indexOf("--chat") + 1] : to.startsWith("orca_session_id:") ? to.slice(16) : world.H);
      hooks.afterSend?.(world);
      return cb(null, okOut({ message: world.message, mutation: { requestId: "rq1" } }));
    }
    if (key === "read") {
      reads.push({ args, opts, at: now });
      const sid = args[2];
      if (world.read) return cb(null, okOut(world.read(sid, n)));
      return cb(null, okOut(conversation(sid, sid === taker && n >= world.showsFrom ? [...OTHERS, notice(), ...OTHERS] : OTHERS)));
    }
    cb(new Error("unexpected command"), "");
  };
  const orca = makeOrca({ cli: "orca", exec });
  const calls = [];
  const wake = makeWakeReceipter({ api: "https://pot.example", tenant: "acme-pot", identity: () => ({ hostAgentId: HOST, key: KEY }), fetchImpl: async (u, i) => { calls.push(JSON.parse(i.body)); ev.push("receipt"); return fetchAnswer(); }, sleep: async () => {} });
  const slept = [];
  const seat = new BotSeat({
    spec: { seat: "helper", mupot_agent_id: AGENT, delivery_kind: "bot", bot_id: BOT, inbox_mode: "attached", ...spec },
    fleet: "f", live: true, orca, registry: { lookup: () => null },
    receipt: (k, x) => receipts.push({ k, ...x }), setCursor: (a, s) => (cursors[a] = s), log: (l) => logs.push(l), wake,
    clock: () => now,
    sleep: async (ms) => { slept.push(ms); now += ms; },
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
  return { seat, orca, world, cmds, ev, sends, reads, logs, receipts, cursors, calls, wake, slept, go, advance, afterSend, count, now: () => now, setNow: (t) => (now = t) };
}

const NOT_SHOWN = "helper: wake test not confirmed: the chat did not show the notice in time";
const UNREADABLE = "helper: wake test not confirmed: the chat could not be read";
const testLines = (r) => r.logs.filter((l) => /wake test/.test(l));

const noReceipt = (r, name, line = null) => {
  assert.equal(r.calls.length, 0, `no receipt: ${name}`);
  assert.equal(r.sends.length, 1, "the mail went out once, whatever the proof says");
  assert.equal(r.cursors[AGENT], 4, "the cursor moved");
  assert.equal(testLines(r).length, 1, `${name}: ${r.logs.join(" | ")}`);
  if (line) assert.equal(testLines(r)[0], line, name);
  else assert.match(testLines(r)[0], /wake test not confirmed: /, name);
  assert.doesNotMatch(testLines(r)[0], /msg_|chat-|wprf_|SECRET/, "no ids and no text");
};

// ---- the chat shows the notice, or does not ------------------------------------------------------

test("the chat shows the notice at once: one confirmation, after the chat was read", async () => {
  const r = rig();
  await r.go(testHint(4));
  assert.equal(r.calls.length, 1, r.logs.join("\n"));
  assert.deepEqual(r.ev, ["chats", "show", "send", "read", "receipt"]);
  assert.equal(r.reads[0].args[2], "chat-home");
  assert.ok(r.logs.includes("helper: wake test confirmed"));
});

test("the notice shows after two questions: confirmed, with 500 ms between the questions", async () => {
  const r = rig({ world: { showsFrom: 3 } });
  await r.go(testHint(4));
  assert.equal(r.calls.length, 1);
  assert.equal(r.count.read, 3);
  assert.deepEqual(r.slept, [PROOF_PAUSE_MS, PROOF_PAUSE_MS]);
  assert.equal(PROOF_PAUSE_MS, 500);
});

test("an answer at the end of the 10 seconds counts, one millisecond later it does not", async () => {
  const accepted = T0 + 3 * 500; // the look (two commands) and the mail
  for (const [late, want] of [[0, 1], [1, 0]]) {
    let r;
    r = rig({ hooks: { read: () => { r.setNow(accepted + PROOF_MS + late); } } });
    await r.go(testHint(4));
    assert.equal(r.calls.length, want, `${late} ms late`);
    if (!want) noReceipt(r, "late", NOT_SHOWN);
  }
  assert.equal(PROOF_MS, 10_000);
});

test("never shown: at most 15 questions", async () => {
  const r = rig({ cmdMs: 1, world: { showsFrom: 1000 } });
  await r.go(testHint(4));
  noReceipt(r, "never", NOT_SHOWN);
  assert.equal(r.count.read, PROOF_QUESTIONS);
  assert.equal(PROOF_QUESTIONS, 15);
});

test("the chat is read only for a wake test: the one idle chat, its newest 20 entries, read-only", async () => {
  const r = rig({ world: { showsFrom: 3 } });
  await r.go(testHint(4));
  for (const q of r.reads) assert.deepEqual(q.args, ["agent", "read", "chat-home", "--limit", "20", "--json"]);
  assert.deepEqual(r.cmds.filter((c) => !["chats", "show", "send", "read"].includes(c)), []);
  const plain = rig();
  await plain.go(hint(4));
  assert.equal(plain.reads.length, 0);
});

test("slow answers: it ends within 10 seconds of the mail, no question gets more time than is left or than 5 seconds", async () => {
  for (const cmdMs of [800, 2_000]) {
    const r = rig({ cmdMs, world: { showsFrom: 1000 } });
    await r.go(testHint(4));
    noReceipt(r, `${cmdMs}`, NOT_SHOWN);
    const accepted = T0 + 3 * cmdMs;
    assert.ok(r.reads.length < PROOF_QUESTIONS);
    for (const q of r.reads) {
      const asked = q.at - cmdMs; // the fake clock moves before the answer
      assert.ok(asked < accepted + PROOF_MS, "nothing is asked after the time");
      assert.equal(q.opts.timeout, Math.min(5_000, accepted + PROOF_MS - asked));
    }
  }
});

test("the pause between two questions never runs past the end of the time limit", async () => {
  const r = rig({ world: { showsFrom: 1000 } });
  r.seat.proofMs = 700; // the first question takes 500 ms
  await r.go(testHint(4));
  noReceipt(r, "time is up", NOT_SHOWN);
  assert.deepEqual(r.slept, [200]);
});

test("an unreadable answer is asked again; unreadable to the end says so", async () => {
  const once = rig({ hooks: { read: (n) => (n === 1 ? { fail: true } : undefined) } });
  await once.go(testHint(4));
  assert.equal(once.calls.length, 1, once.logs.join("\n"));
  for (const answer of [{ fail: true }, { raw: `not json ${MARK}` }]) {
    const r = rig({ hooks: { read: () => answer } });
    await r.go(testHint(4));
    noReceipt(r, "unreadable", UNREADABLE);
    assert.ok(r.count.read > 1);
  }
  // read once without the notice, then unreadable: the chat was readable, it did not show it
  const mixed = rig({ world: { showsFrom: 1000 }, hooks: { read: (n) => (n > 1 ? { fail: true } : undefined) } });
  await mixed.go(testHint(4));
  noReceipt(mixed, "mixed", NOT_SHOWN);
});

// ---- the Home chat changes: only what the idle chat shows counts --------------------------------

test("the Home chat replaced, replaced twice, adopted back, before and after the mail: confirmed only when the idle chat itself shows the notice", async () => {
  const chats = ["chat-home", "chat-n", "chat-m"];
  let confirmed = 0;
  for (const beforeMail of chats) for (const afterMail of chats) for (const duringRead of chats) {
    // `takes`: the chat that got the mail. It is the Home chat at the send, or (hand-over never finished) another one.
    for (const takes of [null, "chat-home", "chat-n"]) {
      const r = rig({
        world: { takes, showsFrom: 2 },
        hooks: { show: (n, w) => { w.afterLook = true; }, send: (n, w) => { w.H = beforeMail; }, afterSend: (w) => { w.H = afterMail; }, read: (n, w) => { w.H = duringRead; } },
      });
      await r.go(testHint(4));
      const took = takes ?? beforeMail;
      const name = `${beforeMail} ${afterMail} ${duringRead} takes=${takes}`;
      assert.equal(r.calls.length, took === "chat-home" ? 1 : 0, name);
      assert.ok(r.reads.every((q) => q.args[2] === "chat-home"), name);
      confirmed += r.calls.length;
    }
  }
  assert.equal(confirmed, 9 + 27);
});

test("another, older chat took the notice and the idle one is Home again at once: none", async () => {
  const r = rig({ world: { takes: "chat-old" }, hooks: { afterSend: (w) => { w.H = "chat-home"; } } });
  await r.go(testHint(4));
  noReceipt(r, "older chat", NOT_SHOWN);
});

// ---- only Orca's own delivery line counts --------------------------------------------------------

test("only a line that begins with Orca's delivery line for this number, in a user message of exactly that chat, counts", async () => {
  const good = line();
  const cases = {
    assistant: [{ kind: "message", role: "assistant", text: good }],
    tool: [{ kind: "tool", name: good, state: "done", text: good }],
    otherKind: [{ kind: "note", role: "user", text: good }],
    bareNumber: [user(MAIL)],
    inASentence: [user(`please look at ${MAIL} again`)],
    inThePayload: [user(`{"id":"${MAIL}","body":"${MARK}"}`)],
    quotedInASentence: [user(`Orca added: ${good}`)],
    indented: [user(`  ${good}`)],
    quoted: [user(`> ${good}`)],
    otherNumber: [user(line("msg_0123456789ac"))],
    otherNumberThenOurs: [user(`${line("msg_0123456789ac")} ${MAIL}`)],
    longerNumber: [user(line(`${MAIL}c`))],
    twoWords: [user(line(MAIL, { cmd: "run orca" }))],
    noCommand: [user(`[Reply: orchestration reply --id ${MAIL} --body '...']`)],
    otherCommand: [user(`[Reply: orca orchestration send --id ${MAIL} --body '...']`)],
    noBody: [user(`[Reply: orca orchestration reply --id ${MAIL}]`)],
    fromWithoutBody: [user(`[Reply: orca orchestration reply --id ${MAIL} --from someone]`)],
    fromTwoWords: [user(line(MAIL, { from: "a b" }))],
    split: [user(`[Reply: orca orchestration reply\n--id ${MAIL} --body '...']`)],
  };
  for (const [name, entries] of Object.entries(cases)) {
    const r = rig({ world: { read: (sid) => conversation(sid, [...OTHERS, ...entries]) } });
    await r.go(testHint(4));
    noReceipt(r, name, NOT_SHOWN);
  }
});

test("both forms of the delivery line, another command name, and any place of the line in the message: confirmed", async () => {
  for (const text of [line(), line(MAIL, { from: "orca_session_id:chat-home" }), line(MAIL, { cmd: "orca-ide" }), `first\n${line()}\nlast`, `first\r\n${line()}\r\nlast`, `${line("msg_0123456789ac")}\n${line()}`]) {
    const r = rig({ world: { read: (sid) => conversation(sid, [user(text)]) } });
    await r.go(testHint(4));
    assert.equal(r.calls.length, 1, JSON.stringify(text));
  }
});

test("any part of the answer missing or of another type: no confirmation and one log line", async () => {
  const GONE = Symbol("gone");
  const set = (o, k, v) => { const c = { ...o }; if (v === GONE) delete c[k]; else c[k] = v; return c; };
  const good = conversation("chat-home", [notice()]);
  const table = [];
  const add = (name, make, other) => table.push([`${name} missing`, make(GONE)], [`${name} of another type`, make(other)]);
  add("orcaSessionId", (v) => set(good, "orcaSessionId", v), 7);
  add("kind", (v) => set(good, "kind", v), 7);
  add("entries", (v) => set(good, "entries", v), "x");
  add("entry kind", (v) => set(good, "entries", [set(notice(), "kind", v)]), 7);
  add("entry role", (v) => set(good, "entries", [set(notice(), "role", v)]), 7);
  add("entry text", (v) => set(good, "entries", [set(notice(), "text", v)]), [line()]);
  table.push(["another chat's answer", set(good, "orcaSessionId", "chat-n")], ["a terminal", set(good, "kind", "terminal")]);
  table.push(["an entry that is no object", set(good, "entries", [null])], ["a list as an entry", set(good, "entries", [[MAIL]])], ["no result", null], ["a list", [notice()]]);
  for (const [name, answer] of table) {
    const r = rig({ cmdMs: 1, world: { read: () => answer } });
    await r.go(testHint(4));
    noReceipt(r, name, UNREADABLE);
  }
  const untouched = rig({ world: { read: () => good } });
  await untouched.go(testHint(4));
  assert.equal(untouched.calls.length, 1);
  const bare = rig({ world: { read: () => set(set(good, "state", GONE), "limited", GONE) } });
  await bare.go(testHint(4));
  assert.equal(bare.calls.length, 1, "`state` and `limited` may be missing");
});

test("an entry of an unknown shape beside the delivery line: the answer cannot be read", async () => {
  for (const odd of [null, {}, { kind: "message" }, { kind: "message", role: "user" }]) {
    for (const entries of [[notice(), odd], [odd, notice()]]) {
      const r = rig({ cmdMs: 1, world: { read: (sid) => conversation(sid, entries) } });
      await r.go(testHint(4));
      noReceipt(r, JSON.stringify(entries.indexOf(odd)) + JSON.stringify(odd), UNREADABLE);
    }
  }
});

// ---- who can be confirmed ------------------------------------------------------------------------

test("a seat that names its own chat (bot_chat, orca_session_id): that chat is looked at before the mail, and it must show the notice", async () => {
  for (const [name, spec, chat] of [
    ["bot_chat", { bot_chat: "chat_9" }, "chat_9"],
    ["session address", { delivery_kind: "mail", mail_to: "orca_session_id:chat_7", bot_id: undefined }, "chat_7"],
  ]) {
    const r = rig({ spec });
    await r.go(testHint(4));
    assert.deepEqual(r.ev, ["show", "send", "read", "receipt"], name);
    assert.equal(r.reads[0].args[2], chat, name);
    const other = rig({ spec, world: { takes: "chat-n" } });
    await other.go(testHint(4));
    noReceipt(other, name, NOT_SHOWN);
  }
});

test("a Home chat without a run (Orca addresses the chat itself), and a mail seat to a bot: confirmed", async () => {
  const noRun = rig({ world: { message: { id: MAIL, to_handle: "orca_session_id:chat-home", from_handle: "mupot-seatlink" } } });
  await noRun.go(testHint(4));
  assert.equal(noRun.calls.length, 1, noRun.logs.join("\n"));
  const mail = rig({ spec: { delivery_kind: "mail", mail_to: `bot:${BOT}`, bot_id: undefined } });
  await mail.go(testHint(4));
  assert.equal(mail.calls.length, 1);
});

test("Orca accepted the mail but named no id: none, and no question", async () => {
  const r = rig({ world: { message: {} } });
  await r.go(testHint(4));
  noReceipt(r, "no id", "helper: wake test not confirmed: Orca did not name the notice");
  assert.deepEqual(r.afterSend(), []);
});

test("busy, unreadable, no Home, two Homes at the look: the mail goes out and the chat is never read", async () => {
  const home = { id: "chat-home", home: true, homeOf: "owner", closed: false };
  for (const [name, c] of Object.entries({
    busy: { world: { state: "working" } },
    odd: { world: { state: "sleeping" } },
    noHome: { world: { chats: [{ ...home, home: false }] } },
    twoHomes: { world: { chats: [home, { ...home, id: "b" }] } },
    showError: { hooks: { show: () => ({ fail: true }) } },
  })) {
    const r = rig(c);
    await r.go(testHint(4));
    noReceipt(r, name);
    assert.deepEqual(r.afterSend(), [], name);
  }
});

test("a remote bot: no confirmation and no question, as before", async () => {
  const r = rig({ spec: { bot_id: undefined, bot_name: "remote-helper", bot_on: "envx", bot_from: "orca_session_id:abc" } });
  await r.go(testHint(4));
  assert.deepEqual(r.cmds, ["send"]);
  assert.equal(r.calls.length, 0);
});

test("a batch without a wake test, and a hint that only looks like one: no extra Orca call", async () => {
  const r = rig();
  await r.go(hint(1), hint(2, { from_agent: "someone", request_id: `wake-proof:${PROOF}` }));
  assert.deepEqual(r.cmds, ["send"]);
  assert.equal(r.calls.length, 0);
  assert.equal(testLines(r).length, 0);
});

// ---- nothing is held back, sent twice or changed -------------------------------------------------

test("the mail itself is untouched by a test: same arguments in the same order, one send", async () => {
  const r = rig();
  await r.go(testHint(4));
  const names = (a) => a.filter((x) => x.startsWith("--"));
  assert.deepEqual(names(r.sends[0]), ["--from", "--to", "--type", "--subject", "--body", "--full", "--json"]);
  const { subject } = formatBotNotice("helper", AGENT, { count: 1, minSeq: 4, maxSeq: 4, ids: ["msg-4"], overflow: 0, dispatches: 0 }, [testHint(4)]);
  assert.equal(r.sends[0][r.sends[0].indexOf("--subject") + 1], subject);
});

test("a mixed batch, and mail that arrives during the proof: every message goes out once at its normal time, cursor and notified receipt are there while the proof runs", async () => {
  let during = null;
  const r = rig({ hooks: { read: (n) => {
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

test("mail type `handoff` and `status` can be confirmed, `question` cannot: the mail is sent as before, one log line says why", async () => {
  const MAIL_SEAT = { delivery_kind: "mail", mail_to: "orca_session_id:chat_7", bot_id: undefined };
  const sent = (r) => r.sends.map((a) => a.filter((x, i) => a[i - 1] !== "--type"));
  const usual = rig();
  await usual.go(testHint(4));
  for (const mail_type of ["handoff", "status"]) {
    const r = rig({ spec: { mail_type } });
    await r.go(testHint(4));
    assert.equal(r.calls.length, 1, mail_type);
  }
  for (const [name, spec] of [["mail_type", { mail_type: "question" }], ["bot_mail_type", { bot_mail_type: "question" }], ["a mail seat", { ...MAIL_SEAT, mail_type: "question" }]]) {
    const r = rig({ spec });
    await r.go(testHint(4));
    noReceipt(r, name, "helper: wake test not confirmed: a seat with mail type question cannot be confirmed");
    assert.deepEqual(r.ev, spec.mail_to ? ["show", "send"] : ["chats", "show", "send"], `${name}: the look before the mail stays, the chat is not read`);
    if (!spec.mail_to) assert.deepEqual(sent(r), sent(usual), `${name}: the same mail but for its type`);
    await r.go(hint(5));
    assert.equal(testLines(r).length, 1, `${name}: ordinary mail adds no line`);
  }
});

// ---- stop ----------------------------------------------------------------------------------------

test("stop during a question, or between two: no confirmation, no further question, no line", async () => {
  for (const world of [{}, { showsFrom: 1000 }]) {
    const r = rig({ world, hooks: { read: (n) => { if (n === 1) r.seat.stop(); } } });
    await r.go(testHint(4));
    assert.equal(r.calls.length, 0);
    assert.equal(r.count.read, 1);
    assert.equal(testLines(r).length, 0);
    assert.equal(r.cursors[AGENT], 4, "the mail that went out is still counted");
  }
});

test("stop while a question is out and never answers: the proof ends at once", async () => {
  const r = rig({ hooks: { read: () => HANG } });
  r.seat.onHints([testHint(4)]);
  await r.seat.chain;
  assert.equal(r.count.read, 1);
  let drained = false;
  const d = r.wake.drain().then(() => (drained = true));
  await new Promise((x) => setTimeout(x, 20));
  assert.equal(drained, false, "still waiting for the answer");
  r.seat.stop();
  await Promise.race([d, new Promise((_, rej) => setTimeout(() => rej(new Error("stop left the proof waiting")), 1000))]);
  assert.equal(r.calls.length, 0);
});

test("the stop of a seat while the look is still going: no mail, no question", async () => {
  const r = rig({ hooks: { show: () => { r.seat.stop(); } } });
  await r.go(testHint(4));
  assert.deepEqual(r.cmds.filter((c) => c === "send" || c === "read"), []);
});

test("40 proofs leave no listener on the seat's stop signal", async () => {
  const r = rig({ cmdMs: 1, world: { read: (sid, n) => conversation(sid, n % 3 ? [] : [notice()]) } });
  for (let i = 0; i < 40; i++) {
    const out = await r.seat.proveGotMail({ chatId: "chat-home", messageId: i % 2 ? MAIL : null, acceptedAt: r.now() });
    assert.equal(out.ok, Boolean(i % 2), out.why);
  }
  assert.equal(getEventListeners(r.seat.ac.signal, "abort").length, 0);
});

test("a proof that was good but the service has stopped by then: no receipt is started", async () => {
  const logs = [], calls = [];
  const wake = makeWakeReceipter({ api: "https://pot.example", tenant: "acme-pot", identity: () => ({ hostAgentId: HOST, key: KEY }), fetchImpl: async (u, i) => { calls.push(i); return json(200, {}); }, sleep: async () => {} });
  let stopped = false;
  await wake.confirm({ seat: "s", agentId: AGENT, tests: [{ proofId: PROOF, messageId: "m", seq: 1 }], idle: true, wait: async () => { stopped = true; return { ok: true }; }, canceled: () => stopped, log: (l) => logs.push(l) });
  assert.equal(calls.length, 0);
  assert.deepEqual(logs, []);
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

// ---- the wrapper: the text of a conversation never leaves it -------------------------------------

const answering = (answer, seen = []) => makeOrca({ cli: "orca", exec: (cli, args, opts, cb) => { seen.push({ args, opts }); answer(cb); } });

test("chatGotMail: the exact command, anonymous, bounded; answers only true, false or null", async () => {
  const seen = [];
  const prev = process.env.ORCA_TERMINAL_HANDLE;
  process.env.ORCA_TERMINAL_HANDLE = "term_someone";
  try {
    const o = answering((cb) => cb(null, okOut(conversation("chat-home", [...OTHERS, notice()]))), seen);
    assert.equal(await o.chatGotMail("chat-home", MAIL), true);
    assert.equal(await o.chatGotMail("chat-home", "msg_ffffffffffff"), false);
    assert.deepEqual(seen[0].args, ["agent", "read", "chat-home", "--limit", "20", "--json"]);
    assert.equal(seen[0].opts.timeout, 5_000);
    assert.equal(seen[0].opts.maxBuffer, 2 * 1024 * 1024);
    assert.equal(seen[0].opts.cwd, "/");
    assert.equal(seen[0].opts.env.ORCA_TERMINAL_HANDLE, undefined);
    const ac = new AbortController();
    await o.chatGotMail("chat-home", MAIL, { timeoutMs: 1234, signal: ac.signal });
    assert.equal(seen[2].opts.timeout, 1234);
    assert.equal(seen[2].opts.signal, ac.signal);
  } finally {
    if (prev === undefined) delete process.env.ORCA_TERMINAL_HANDLE; else process.env.ORCA_TERMINAL_HANDLE = prev;
  }
});

test("chatGotMail: an id of another shape runs no command", async () => {
  const seen = [];
  const o = answering((cb) => cb(null, okOut(conversation("chat-home", [user(line("msg_1")), user(line("msg_0123456789abc")), user(line(".*"))]))), seen);
  for (const id of ["msg_1", "msg_0123456789abc", "msg_0123456789AB", ".*", "", null, 7]) assert.equal(await o.chatGotMail("chat-home", id), null, String(id));
  for (const sid of ["", "--help", "a b", null, 7]) assert.equal(await o.chatGotMail(sid, MAIL), null, String(sid));
  assert.equal(seen.length, 0);
});

test("no text of a conversation reaches an answer, an error, a log line or a receipt", async () => {
  const answers = [
    (cb) => cb(null, okOut(conversation("chat-home", [...OTHERS, notice()]))),
    (cb) => cb(null, okOut(conversation("chat-home", OTHERS))),
    (cb) => cb(null, `{not json ${MARK}`),
    (cb) => cb(Object.assign(new Error(`x ${MARK}`), { code: 1 }), JSON.stringify({ ok: false, error: { code: MARK, message: MARK } })),
    () => { throw new Error(MARK); },
  ];
  for (const a of answers) {
    const out = await answering(a).chatGotMail("chat-home", MAIL);
    assert.ok(out === true || out === false || out === null, String(out));
  }
  for (const c of [{}, { world: { showsFrom: 1000 } }, { hooks: { read: () => ({ fail: true }) } }]) {
    const r = rig(c);
    await r.go(testHint(4));
    assert.ok(!JSON.stringify([r.logs, r.receipts, r.calls]).includes(MARK));
  }
});

// A real executable `orca`. `read` decides what `agent read` does: "show", "hang" (writes its pid) or "large".
function program(dir, read) {
  const cli = path.join(dir, "orca");
  fs.writeFileSync(cli, `#!/usr/bin/env node
const fs = require("node:fs");
const a = process.argv.slice(2);
const ok = (result) => process.stdout.write(JSON.stringify({ ok: true, result }));
const k = a.slice(0, 2).join(" ");
const entry = ${JSON.stringify(notice())};
if (k === "bot chats") ok({ chats: [{ id: "chat-home", home: true, homeOf: "owner", closed: false }] });
else if (k === "agent show") ok({ orcaSessionId: a[2], kind: "chat", places: [{ orcaSessionId: a[2], kind: "chat", state: "done" }] });
else if (k === "orchestration send") ok({ message: { id: "${MAIL}", from_handle: "mupot-seatlink" }, mutation: { requestId: "rq" } });
else if (${JSON.stringify(read)} === "hang") { fs.writeFileSync(${JSON.stringify(dir)} + "/pid", String(process.pid)); setInterval(() => {}, 1000); }
else if (k === "agent read") ok({ orcaSessionId: a[2], kind: "chat", entries: ${JSON.stringify(read)} === "large" ? [entry, { kind: "message", role: "assistant", text: "x".repeat(3 * 1024 * 1024) }] : [entry] });
else process.exit(1);
`, { mode: 0o755 });
  return cli;
}
async function withProgram(read, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "got-mail-"));
  try {
    await fn(program(dir, read), dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
function realSeat(cli) {
  const logs = [], calls = [];
  const wake = makeWakeReceipter({ api: "https://pot.example", tenant: "acme-pot", identity: () => ({ hostAgentId: HOST, key: KEY }), fetchImpl: async (u, i) => { calls.push(i); return json(200, {}); }, sleep: async () => {} });
  const seat = new BotSeat({
    spec: { seat: "helper", mupot_agent_id: AGENT, delivery_kind: "bot", bot_id: BOT, inbox_mode: "attached" },
    fleet: "f", live: true, orca: makeOrca({ cli }), registry: { lookup: () => null },
    receipt: () => {}, setCursor: () => {}, log: (l) => logs.push(l), wake,
  });
  return { seat, wake, logs, calls };
}

test("through a real executable `orca`: confirmed", async () => {
  await withProgram("show", async (cli) => {
    const r = realSeat(cli);
    r.seat.onHints([testHint(4)]);
    await r.seat.chain;
    await r.wake.drain();
    assert.equal(r.calls.length, 1, r.logs.join("\n"));
  });
});

test("an answer that is too large is not read: null, also when the id stands at its start", async () => {
  await withProgram("large", async (cli) => {
    assert.equal(await makeOrca({ cli }).chatGotMail("chat-home", MAIL), null);
  });
});

test("an answer that does not come in time: null", async () => {
  await withProgram("hang", async (cli) => {
    assert.equal(await makeOrca({ cli }).chatGotMail("chat-home", MAIL, { timeoutMs: 300 }), null);
  });
});

test("stop during the question: the real orca program is ended, not only ignored", async () => {
  await withProgram("hang", async (cli, dir) => {
    const r = realSeat(cli);
    r.seat.onHints([testHint(4)]);
    const pidFile = path.join(dir, "pid");
    for (let i = 0; i < 100 && !(fs.existsSync(pidFile) && fs.readFileSync(pidFile, "utf8")); i++) await new Promise((x) => setTimeout(x, 50));
    const pid = Number(fs.readFileSync(pidFile, "utf8"));
    r.seat.stop();
    let alive = true;
    for (let i = 0; i < 40 && alive; i++) {
      try { process.kill(pid, 0); await new Promise((x) => setTimeout(x, 50)); } catch { alive = false; }
    }
    assert.equal(alive, false, "the child process ended within 2 seconds of stop()");
    await r.wake.drain();
    assert.equal(r.calls.length, 0);
  });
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

