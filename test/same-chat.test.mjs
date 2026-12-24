// A wake test is confirmed only when the SAME chat that was idle took the notice (lib/bot-seat.mjs
// proveSameChat). Everything goes through the real wrappers of lib/orca.mjs: a fake `orca` program that prints the
// real shapes (test/fixtures/fake-orca.mjs, used for the happy paths), and a fake exec that prints the same
// shapes in process (used for the many odd answers, with a fake clock; no test waits for real seconds).
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BotSeat, WAKE_PROOF_MS, WAKE_PROOF_QUESTIONS } from "../lib/bot-seat.mjs";
import { toHint } from "../lib/hints.mjs";
import { makeWakeReceipter, readSmall, STOP_WAIT_MS } from "../lib/wake-receipt.mjs";
import { makeOrca } from "../lib/orca.mjs";

const KEY = crypto.generateKeyPairSync("ed25519").privateKey;
const HOST = "11111111-1111-4111-8111-111111111111";
const AGENT = "22222222-2222-4222-8222-222222222222";
const BOT = "5eed0006-0000-4000-8000-000000000006";
const PROOF = "wprf_" + "ab12".repeat(8);
const hint = (seq, extra = {}) => toHint({ id: `msg-${seq}`, seq, from_agent: "alpha", kind: "message", request_id: `req-${seq}`, ...extra });
const testHint = (seq, proof = PROOF) => hint(seq, { from_agent: "mupot-onboarding", request_id: `wake-proof:${proof}` });
const json = (status, body = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const T0_MS = Date.parse("2026-01-01T10:00:00Z") + 400; // 10:00:00.4
const T0_SEC = Math.floor(T0_MS / 1000);
const iso = (sec) => new Date(sec * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
const MARK = "zebra-marker-secret";

// ---- the world Orca answers from ------------------------------------------------------------

const place = (id, extra = {}) => ({ orcaSessionId: id, kind: "chat", agent: "codex", state: "done", title: MARK, lastAssistantMessage: MARK, ...extra });
const chatShow = (id, extra = {}) => ({ orcaSessionId: id, kind: "chat", places: [place(id)], ...extra });
const homeList = (id = "chat_h", extra = {}) => ({ chats: [{ id, title: MARK, home: true, homeOf: "owner", closed: false, ...extra }, { id: "chat_o", title: "o", home: false, homeOf: null, closed: false }] });
const sendAnswer = (extra = {}) => ({ message: { id: "msg_1", run_id: "run_1", to_handle: "run:run_1", from_handle: "mupot-seatlink", type: "handoff", created_at: iso(T0_SEC), delivered_at: null, ...extra }, mutation: { requestId: "rq_1", replayed: false } });
const row = (extra = {}) => ({ id: "msg_1", type: "handoff", from: "mupot-seatlink", to: "run:run_1", subject: MARK, handled: true, ...extra });
const inbox = (...rows) => ({ messages: rows });
const runAnswer = (extra = {}) => ({ run: { id: "run_1", objective: MARK, coordinator_handle: null, consumer_generation: 1, legacy: 0, created_at: iso(T0_SEC - 3600), updated_at: iso(T0_SEC - 3600), ...extra } });
const OLD_RUN = runAnswer();
const defaults = () => ({
  "orch:send": sendAnswer(),
  "bot:chats": homeList(),
  "agent:show": (n, args) => chatShow(args[2]),
  "orch:inbox": [inbox(row({ handled: false })), inbox(row())],
  "orch:run-show": OLD_RUN,
});

// An in-process fake `orca`: prints the same JSON shapes. Each call takes 500 ms of the fake clock.
function fakeExec(world, clock) {
  const counts = {};
  return (cli, args, opts, cb) => {
    const key = args[0] === "orchestration" ? `orch:${args[1]}` : `${args[0]}:${args[1]}`;
    const n = (counts[key] = (counts[key] ?? 0) + 1) - 1;
    const call = { key, args, opts, aborted: false, answered: false, at: clock.now };
    world.calls.push(call);
    clock.now += clock.callMs;
    let a = world.answers[key];
    if (Array.isArray(a)) a = a[Math.min(n, a.length - 1)];
    if (typeof a === "function") a = a(n, args);
    const finish = (v) => {
      if (call.aborted) return;
      call.answered = true;
      if (v instanceof Error) return cb(Object.assign(new Error(`failed ${MARK}`), { code: 1 }), JSON.stringify({ ok: false, error: { code: "boom", message: `bad ${MARK}` } }));
      cb(null, typeof v === "string" ? v : JSON.stringify({ ok: true, result: v }));
    };
    opts?.signal?.addEventListener("abort", () => {
      if (call.answered || call.aborted) return;
      call.aborted = true;
      cb(Object.assign(new Error("aborted"), { code: "ABORT_ERR" }), "");
    }, { once: true });
    if (opts?.signal?.aborted) return opts.signal.dispatchEvent(new Event("abort"));
    Promise.resolve(a).then(finish, finish);
  };
}

function rig({ answers = {}, spec = {}, fetchAnswers = [json(200)], via = "exec", cli = null, callMs = 500 } = {}) {
  const clock = { now: T0_MS, callMs };
  const world = { answers: { ...defaults(), ...answers }, calls: [] };
  const orca = makeOrca(via === "exec" ? { cli: "orca", exec: fakeExec(world, clock) } : { cli });
  const logs = [], receipts = [], cursors = {}, fetches = [], timers = [];
  const sleeps = [];
  const fetchImpl = async (url, init) => {
    fetches.push({ url, body: JSON.parse(init.body), sentAfterCalls: world.calls.length, at: clock.now });
    const a = fetchAnswers[Math.min(fetches.length - 1, fetchAnswers.length - 1)];
    return typeof a === "function" ? a() : a.clone();
  };
  const wake = makeWakeReceipter({ api: "https://pot.example", tenant: "acme-pot", identity: () => ({ hostAgentId: HOST, key: KEY }), fetchImpl, sleep: async () => {} });
  const seat = new BotSeat({
    spec: { seat: "helper", mupot_agent_id: AGENT, delivery_kind: "bot", bot_id: BOT, inbox_mode: "attached", ...spec },
    fleet: "f", live: true, orca, registry: { lookup: () => null },
    receipt: (k, x) => receipts.push({ k, ...x }), setCursor: (a, s) => (cursors[a] = s), log: (l) => logs.push(l), wake, wakeLookMs: 5000,
    clock: () => clock.now,
    sleep: async (ms) => { sleeps.push(ms); clock.now += ms; },
    setTimer: (fn, ms) => { const t = { fn, at: clock.now + ms }; timers.push(t); return t; },
    clearTimer: (t) => { const i = timers.indexOf(t); if (i >= 0) timers.splice(i, 1); },
  });
  const calls = (key) => world.calls.filter((c) => c.key === key);
  const after = () => { const i = world.calls.findIndex((c) => c.key === "orch:send"); return i < 0 ? [] : world.calls.slice(i + 1); };
  const go = async (...h) => { seat.onHints(h); await seat.chain; await wake.drain(); };
  return { seat, world, orca, clock, logs, receipts, cursors, fetches, timers, sleeps, calls, after, go, wake };
}
const notConfirmed = (r) => r.logs.filter((l) => /wake test not confirmed/.test(l));
const sendArgs = (r) => r.calls("orch:send").map((c) => c.args);
const noIds = (r) => { const t = r.logs.filter((l) => /wake test/.test(l)).join("\n"); assert.ok(!/msg_|run_|chat_|wprf_|wake-proof|5eed0006/.test(t), t); };

// ---- the fake program: every command once, the happy path ------------------------------------

function programRig(answers = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "same-chat-"));
  const world = path.join(dir, "world.json"), log = path.join(dir, "calls.log");
  fs.writeFileSync(world, JSON.stringify({ answers: { ...defaults(), "agent:show": chatShow("chat_h"), ...answers } }));
  fs.writeFileSync(log, "");
  const env = { FAKE_ORCA_WORLD: world, FAKE_ORCA_LOG: log };
  const saved = {};
  for (const [k, v] of Object.entries(env)) { saved[k] = process.env[k]; process.env[k] = v; }
  const restore = () => { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } fs.rmSync(dir, { recursive: true, force: true }); };
  const seen = () => fs.readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  return { cli: path.join(import.meta.dirname, "fixtures/fake-orca.mjs"), restore, seen };
}

test("a real program prints the shapes: taken by the same Home chat, run never moved: one confirmation, after handled was seen", async () => {
  const p = programRig();
  try {
    const r = rig({ via: "program", cli: p.cli });
    await r.go(testHint(4));
    const keys = p.seen().map((c) => c.key);
    assert.deepEqual(keys.slice(0, 5), ["bot:chats", "agent:show", "orch:send", "orch:inbox", "orch:inbox"]);
    assert.deepEqual(keys.slice(5).sort(), ["bot:chats", "orch:run-show"], "the two final reads may run together, in either order");
    const inboxCall = p.seen().find((c) => c.key === "orch:inbox");
    assert.deepEqual(inboxCall.args, ["orchestration", "inbox", "--terminal", "run:run_1", "--limit", "20", "--json"]);
    assert.deepEqual(p.seen().find((c) => c.key === "orch:run-show").args, ["orchestration", "run-show", "--id", "run_1", "--full", "--json"]);
    assert.equal(r.fetches.length, 1);
    assert.deepEqual(r.logs.filter((l) => /wake test/.test(l)), ["helper: wake test confirmed"]);
    assert.equal(r.cursors[AGENT], 4);
    assert.ok(!JSON.stringify([r.logs, r.receipts]).includes(MARK));
  } finally {
    p.restore();
  }
});

test("a real program: a dropped mail (handled, but the run changed hands) is not confirmed", async () => {
  const p = programRig({ "orch:run-show": runAnswer({ consumer_generation: 2, updated_at: iso(T0_SEC + 1) }) });
  try {
    const r = rig({ via: "program", cli: p.cli });
    await r.go(testHint(4));
    assert.equal(r.fetches.length, 0);
    assert.deepEqual(notConfirmed(r), ["helper: wake test not confirmed: the bot's Home chat changed meanwhile"]);
  } finally {
    p.restore();
  }
});

// ---- the happy path and the order --------------------------------------------------------------

test("taken, same Home, run unchanged: exactly one confirmation, sent after handled was seen and after the second look", async () => {
  const r = rig();
  await r.go(testHint(4));
  assert.equal(r.fetches.length, 1);
  assert.deepEqual(notConfirmed(r), []);
  assert.ok(r.logs.includes("helper: wake test confirmed"));
  const names = r.world.calls.map((c) => c.key);
  assert.deepEqual(names, ["bot:chats", "agent:show", "orch:send", "orch:inbox", "orch:inbox", "bot:chats", "orch:run-show"]);
  assert.equal(r.fetches[0].sentAfterCalls, names.length, "the confirmation goes out after every question");
  assert.ok(r.world.calls[4].answered);
  assert.equal(r.fetches[0].body.message_id, "msg-4");
  assert.equal(r.sleeps.length, 1, "one pause of 250 ms between the two inbox questions");
  assert.equal(r.sleeps[0], 250);
  noIds(r);
});

test("a handled row that is not there yet is waited for; the confirmation never comes before the handled answer", async () => {
  const r = rig({ answers: { "orch:inbox": [inbox(), inbox(row({ handled: false })), inbox(row({ handled: false })), inbox(row())] } });
  await r.go(testHint(4));
  assert.equal(r.calls("orch:inbox").length, 4);
  assert.equal(r.fetches.length, 1);
  assert.equal(r.fetches[0].sentAfterCalls, r.world.calls.length);
});

test("the mail is untouched: same arguments in every case, no --chat, and the order look, mail", async () => {
  const base = rig();
  await base.go(testHint(4));
  const args = sendArgs(base)[0];
  assert.ok(!args.includes("--chat"));
  assert.deepEqual(args.slice(0, 8), ["orchestration", "send", "--from", "mupot-seatlink", "--to", `bot:${BOT}`, "--type", "handoff"]);
  for (const answers of [{ "orch:inbox": inbox(row({ handled: false })) }, { "orch:run-show": runAnswer({ consumer_generation: 3, updated_at: iso(T0_SEC) }) }, { "bot:chats": [homeList(), homeList("chat_x")] }, { "agent:show": (n, a) => chatShow(a[2], { kind: "terminal" }) }]) {
    const r = rig({ answers });
    await r.go(testHint(4));
    assert.deepEqual(sendArgs(r), sendArgs(base), JSON.stringify(Object.keys(answers)));
  }
});

// ---- the Home chat and the run -----------------------------------------------------------------

test("the Home chat replaced between the look and the mail: no confirmation", async () => {
  const r = rig({ answers: { "bot:chats": [homeList("chat_h"), homeList("chat_new")], "orch:run-show": runAnswer({ consumer_generation: 2, updated_at: iso(T0_SEC + 1) }) } });
  await r.go(testHint(4));
  assert.equal(r.fetches.length, 0);
  assert.deepEqual(notConfirmed(r), ["helper: wake test not confirmed: the bot's Home chat changed meanwhile"]);
});

test("the Home chat replaced between the mail and the taking: no confirmation", async () => {
  const r = rig({ answers: { "bot:chats": [homeList("chat_h"), homeList("chat_new")] } });
  await r.go(testHint(4));
  assert.equal(r.fetches.length, 0);
  assert.equal(notConfirmed(r).length, 1);
});

test("replaced and changed back to the same chat: the ids are equal, only the run shows it", async () => {
  const r = rig({ answers: { "orch:run-show": runAnswer({ consumer_generation: 3, updated_at: iso(T0_SEC + 1) }) } });
  await r.go(testHint(4));
  assert.equal(r.fetches.length, 0);
  assert.deepEqual(notConfirmed(r), ["helper: wake test not confirmed: the bot's Home chat changed meanwhile"]);
});

test("a dropped mail: handled is true, the run changed hands (generation up, updated_at after T0)", async () => {
  const r = rig({ answers: { "orch:run-show": runAnswer({ consumer_generation: 2, updated_at: iso(T0_SEC + 2) }) } });
  await r.go(testHint(4));
  assert.equal(r.fetches.length, 0);
  assert.equal(notConfirmed(r).length, 1);
});

test("updated_at in the same second as T0: no confirmation; the second before it: confirmed", async () => {
  const same = rig({ answers: { "orch:run-show": runAnswer({ consumer_generation: 2, updated_at: iso(T0_SEC) }) } });
  await same.go(testHint(4));
  assert.equal(same.fetches.length, 0);
  const before = rig({ answers: { "orch:run-show": runAnswer({ consumer_generation: 2, updated_at: iso(T0_SEC - 1) }) } });
  await before.go(testHint(4));
  assert.equal(before.fetches.length, 1);
});

test("a run at generation 1 created by this very mail is confirmed, also in or after the second of T0", async () => {
  for (const sec of [T0_SEC, T0_SEC + 1]) {
    const r = rig({ answers: { "orch:run-show": runAnswer({ consumer_generation: 1, created_at: iso(sec), updated_at: iso(sec) }) } });
    await r.go(testHint(4));
    assert.equal(r.fetches.length, 1, String(sec));
  }
  // generation 1 but updated after it was created: it moved, so only the time rule can confirm it
  const moved = rig({ answers: { "orch:run-show": runAnswer({ consumer_generation: 1, created_at: iso(T0_SEC - 9), updated_at: iso(T0_SEC + 1) }) } });
  await moved.go(testHint(4));
  assert.equal(moved.fetches.length, 0);
});

test("a run that changed hands long ago is confirmed", async () => {
  const r = rig({ answers: { "orch:run-show": runAnswer({ consumer_generation: 7, created_at: iso(T0_SEC - 90000), updated_at: iso(T0_SEC - 600) }) } });
  await r.go(testHint(4));
  assert.equal(r.fetches.length, 1);
});

test("odd runs: another id, no generation, a generation of 0 or as text, odd times: no confirmation", async () => {
  const bad = [
    runAnswer({ id: "run_2" }), runAnswer({ consumer_generation: undefined }), runAnswer({ consumer_generation: 0 }), runAnswer({ consumer_generation: "1" }),
    runAnswer({ created_at: "yesterday" }), runAnswer({ updated_at: undefined }), runAnswer({ updated_at: 1767261600 }), runAnswer({ updated_at: "2026-01-01 09:00:00" }),
    { run: null }, {}, "garbage",
  ];
  for (const a of bad) {
    const r = rig({ answers: { "orch:run-show": a } });
    await r.go(testHint(4));
    assert.equal(r.fetches.length, 0, JSON.stringify(a));
    assert.equal(notConfirmed(r).length, 1);
    assert.ok(r.calls("orch:run-show").length <= 1);
  }
});

// ---- the inbox ---------------------------------------------------------------------------------

test("odd inbox answers: no confirmation, and the number of questions stays within the limit", async () => {
  const cases = {
    "M missing for ever": inbox(row({ id: "msg_other" })),
    "M twice": inbox(row(), row()),
    "M with another to": inbox(row({ to: "run:run_2" })),
    "to missing": inbox(row({ to: undefined })),
    "handled as a string": inbox(row({ handled: "true" })),
    "handled missing": inbox(row({ handled: undefined })),
    "never handled": inbox(row({ handled: false })),
    "not a list": { messages: "x" },
    "empty answer": {},
    "an error": new Error("down"),
    "not json": "no json here",
  };
  for (const [name, a] of Object.entries(cases)) {
    const r = rig({ answers: { "orch:inbox": a } });
    await r.go(testHint(4));
    assert.equal(r.fetches.length, 0, name);
    assert.equal(notConfirmed(r).length, 1, name);
    assert.ok(r.world.calls.length <= WAKE_PROOF_QUESTIONS + 2, `${name}: ${r.world.calls.length} questions`); // + the look (2), the mail is no question
    assert.ok(r.after().length <= WAKE_PROOF_QUESTIONS, `${name}: ${r.after().length} after the mail`);
    assert.equal(r.calls("orch:run-show").length, 0, name);
    assert.equal(r.cursors[AGENT], 4, "the mail and its cursor are not affected");
    noIds(r);
  }
});

test("never handled: at most 15 questions after the mail, one at a time, with a pause of 250 ms, and the wording says it was late", async () => {
  const r = rig({ answers: { "orch:inbox": inbox(row({ handled: false })) } });
  await r.go(testHint(4));
  assert.deepEqual(notConfirmed(r), ["helper: wake test not confirmed: Orca did not say in time that the chat took the notice"]);
  assert.ok(r.after().length <= 15 && r.after().length >= 10);
  assert.ok(r.sleeps.every((ms) => ms === 250));
  // one at a time: no question starts before the earlier one was answered
  for (const c of r.calls("orch:inbox")) assert.ok(c.answered);
  for (let i = 1; i < r.calls("orch:inbox").length; i++) assert.ok(r.calls("orch:inbox")[i].at >= r.calls("orch:inbox")[i - 1].at + 500 + 250);
  assert.ok(r.clock.now - r.calls("orch:send")[0].at <= WAKE_PROOF_MS + 500 + 5000);
});

test("quick answers that never say handled: the 15 questions are the limit, not the clock", async () => {
  const r = rig({ callMs: 1, answers: { "orch:inbox": inbox(row({ handled: false })) } });
  await r.go(testHint(4));
  assert.equal(r.fetches.length, 0);
  assert.ok(r.after().length <= WAKE_PROOF_QUESTIONS, `${r.after().length} questions after the mail`);
  assert.ok(r.clock.now - T0_MS < WAKE_PROOF_MS, "well inside the 10 seconds, so only the number stopped it");
  const handledLate = rig({ callMs: 1, answers: { "orch:inbox": (n) => inbox(row({ handled: n >= 14 })) } });
  await handledLate.go(testHint(4));
  assert.equal(handledLate.fetches.length, 0, "handled on the 15th question is too late to ask for the reads");
  assert.ok(handledLate.after().length <= WAKE_PROOF_QUESTIONS);
});

test("handled only after more than 10 seconds: no confirmation (fake clock)", async () => {
  // each question takes 3 s of the fake clock, so the deadline is reached before the row says handled
  const r = rig({ answers: { "orch:inbox": (n) => inbox(row({ handled: false })) } });
  const exec = r.world; // same world; slow every inbox question
  const slow = makeOrca({ cli: "orca", exec: (cli, args, opts, cb) => { if (args[1] === "inbox") r.clock.now += 3000; return fakeExec(r.world, r.clock)(cli, args, opts, cb); } });
  r.seat.orca = slow;
  r.world.answers["orch:inbox"] = (n) => inbox(row({ handled: n >= 3 }));
  await r.go(testHint(4));
  assert.equal(r.fetches.length, 0);
  assert.deepEqual(notConfirmed(r), ["helper: wake test not confirmed: Orca did not say in time that the chat took the notice"]);
  assert.ok(exec.calls.filter((c) => c.key === "orch:inbox").length <= 15);
});

test("a question is given at most 5 seconds, and less when the 10 seconds are nearly used", async () => {
  const r = rig({ answers: { "orch:inbox": inbox(row({ handled: false })) } });
  await r.go(testHint(4));
  for (const c of [...r.calls("orch:inbox"), ...r.calls("orch:run-show")]) assert.ok(c.opts.timeout <= 5000 && c.opts.timeout > 0);
  assert.equal(r.calls("orch:inbox")[0].opts.timeout, 5000);
});

test("the inbox wrapper keeps only id, to and handled; the run wrapper only its four fields", async () => {
  const r = rig();
  const rows = await r.orca.inboxOfRun("run_1");
  assert.deepEqual(rows, { messages: [{ id: "msg_1", to: "run:run_1", handled: false }] });
  assert.deepEqual(await r.orca.runShow("run_1"), { run: { id: "run_1", consumer_generation: 1, created_at: iso(T0_SEC - 3600), updated_at: iso(T0_SEC - 3600) } });
  for (const call of [() => r.orca.inboxOfRun("run_1"), () => r.orca.runShow("run_1")]) assert.ok(!JSON.stringify(await call()).includes(MARK));
  for (const bad of ["", "run 1", "--x", "../x", null]) {
    await assert.rejects(r.orca.inboxOfRun(bad));
    await assert.rejects(r.orca.runShow(bad));
  }
  const failing = rig({ answers: { "orch:inbox": new Error("x"), "orch:run-show": new Error("x") } });
  for (const call of [() => failing.orca.inboxOfRun("run_1"), () => failing.orca.runShow("run_1")]) {
    await assert.rejects(call(), (e) => !String(e.message + e.stack).includes(MARK));
  }
  assert.deepEqual(r.calls("orch:inbox")[0].args.slice(0, 4), ["orchestration", "inbox", "--terminal", "run:run_1"]);
  assert.equal(r.calls("orch:inbox")[0].opts.cwd, "/");
});

test("the mail answer: run_id and to_handle must agree; a missing or odd run means no confirmation and no question after the mail", async () => {
  for (const extra of [{ run_id: "run_2" }, { to_handle: "run:run_2" }, { to_handle: "bot:x" }, { run_id: undefined }, { to_handle: undefined }, { run_id: "" }, { run_id: 7 }]) {
    const r = rig({ answers: { "orch:send": sendAnswer(extra) } });
    await r.go(testHint(4));
    assert.equal(r.fetches.length, 0, JSON.stringify(extra));
    assert.equal(notConfirmed(r).length, 1);
    assert.deepEqual(r.after(), [], "no question after the mail");
    assert.equal(r.cursors[AGENT], 4);
  }
});

// ---- the look ----------------------------------------------------------------------------------

test("no Home, two Homes, a closed Home, a Home of someone else, no closed flag: no confirmation and no question after the mail", async () => {
  const cases = [
    { chats: [{ id: "c", home: false, closed: false }] },
    homeListTwo(),
    homeList("chat_h", { closed: true }),
    homeList("chat_h", { closed: undefined }),
    homeList("chat_h", { homeOf: "someone" }),
    { chats: "garbage" },
    new Error("down"),
  ];
  function homeListTwo() { return { chats: [homeList().chats[0], { ...homeList("chat_2").chats[0] }] }; }
  for (const c of cases) {
    const r = rig({ answers: { "bot:chats": c } });
    await r.go(testHint(4));
    assert.equal(r.fetches.length, 0, JSON.stringify(c));
    assert.ok(r.calls("orch:send").length === 1, "the mail still goes");
    assert.deepEqual(r.after(), [], "no question after the mail");
    assert.equal(notConfirmed(r).length, 1);
    assert.equal(r.cursors[AGENT], 4);
  }
});

test("busy or unreadable at the look: the mail goes out, no confirmation, no question after the mail", async () => {
  for (const show of [chatShow("chat_h", { places: [place("chat_h", { state: "working" })] }), chatShow("chat_h", { places: [place("chat_h", { state: "blocked" })] }), new Error("x"), "no json"]) {
    const r = rig({ answers: { "agent:show": show } });
    await r.go(testHint(4));
    assert.equal(r.fetches.length, 0);
    assert.deepEqual(r.after(), []);
    assert.equal(r.calls("orch:send").length, 1);
  }
});

test("kind terminal or missing, at the top or in one place: not a chat, no confirmation", async () => {
  const shows = [
    chatShow("chat_h", { kind: "terminal" }), chatShow("chat_h", { kind: undefined }), chatShow("chat_h", { kind: "Chat" }),
    chatShow("chat_h", { places: [place("chat_h", { kind: "terminal" })] }), chatShow("chat_h", { places: [place("chat_h"), place("chat_h", { kind: undefined })] }),
    chatShow("chat_h", { places: [place("chat_h"), place("chat_h", { kind: "terminal" })] }),
  ];
  for (const s of shows) {
    const r = rig({ answers: { "agent:show": s } });
    await r.go(testHint(4));
    assert.equal(r.fetches.length, 0, JSON.stringify(s.kind) + JSON.stringify(s.places.map((p) => p.kind)));
    assert.deepEqual(r.after(), []);
  }
  const ok = rig();
  await ok.go(testHint(4));
  assert.equal(ok.fetches.length, 1);
});

test("the wrappers pass kind and closed on and nothing else", async () => {
  const r = rig();
  assert.deepEqual(await r.orca.agentShow("chat_h"), { orcaSessionId: "chat_h", kind: "chat", places: [{ orcaSessionId: "chat_h", kind: "chat", state: "done" }] });
  assert.deepEqual(await r.orca.botChats(BOT), { chats: [{ id: "chat_h", home: true, homeOf: "owner", closed: false }, { id: "chat_o", home: false, homeOf: null, closed: false }] });
});

// ---- a fixed chat, a mail seat, a remote bot -----------------------------------------------------

test("a seat with its own bot_chat: that chat is H, and in d it must still be open in the list", async () => {
  const listed = (closed) => ({ chats: [{ id: "chat_9", home: false, homeOf: null, closed }] });
  const ok = rig({ spec: { bot_chat: "chat_9" }, answers: { "bot:chats": listed(false) } });
  await ok.go(testHint(4));
  assert.equal(ok.fetches.length, 1);
  assert.ok(ok.calls("bot:chats").every((c) => c.at > ok.calls("orch:send")[0].at), "the list is only asked after the mail");
  assert.ok(sendArgs(ok)[0].includes("--chat"), "the mail names the chat as before");
  const closed = rig({ spec: { bot_chat: "chat_9" }, answers: { "bot:chats": listed(true) } });
  await closed.go(testHint(4));
  assert.equal(closed.fetches.length, 0);
  assert.deepEqual(notConfirmed(closed), ["helper: wake test not confirmed: the bot's Home chat changed meanwhile"]);
  const notListed = rig({ spec: { bot_chat: "chat_9" }, answers: { "bot:chats": { chats: [] } } }); // not in the list, but readable
  await notListed.go(testHint(4));
  assert.equal(notListed.fetches.length, 1);
  const gone = rig({ spec: { bot_chat: "chat_9" }, answers: { "bot:chats": { chats: [] }, "agent:show": [(n, a) => chatShow(a[2]), new Error("no such chat")] } });
  await gone.go(testHint(4));
  assert.equal(gone.fetches.length, 0);
  assert.ok(gone.after().length <= 15);
});

test("a mail seat with orca_session_id:<id>: the same steps; no run named means no confirmation", async () => {
  const spec = { delivery_kind: "mail", mail_to: "orca_session_id:chat_7", bot_id: undefined };
  const r = rig({ spec });
  await r.go(testHint(4));
  assert.equal(r.fetches.length, 1);
  assert.deepEqual(r.calls("agent:show").map((c) => c.args[2]), ["chat_7", "chat_7"]);
  assert.equal(r.calls("bot:chats").length, 0);
  const noRun = rig({ spec, answers: { "orch:send": { message: { id: "msg_1", to_handle: "orca_session_id:chat_7" }, mutation: { requestId: "rq" } } } });
  await noRun.go(testHint(4));
  assert.equal(noRun.fetches.length, 0);
  assert.deepEqual(noRun.after(), []);
  const moved = rig({ spec, answers: { "orch:run-show": runAnswer({ consumer_generation: 2, updated_at: iso(T0_SEC) }) } });
  await moved.go(testHint(4));
  assert.equal(moved.fetches.length, 0);
});

test("a remote bot: no confirmation as before, no look and no question", async () => {
  const r = rig({ spec: { bot_id: undefined, bot_name: "remote-helper", bot_on: "envx", bot_from: "orca_session_id:abc" } });
  await r.go(testHint(4));
  assert.equal(r.fetches.length, 0);
  assert.deepEqual(r.world.calls.map((c) => c.key), ["orch:send"]);
});

// ---- batches and timing -----------------------------------------------------------------------

test("a batch without a wake test: no extra Orca call before or after the mail", async () => {
  const r = rig();
  await r.go(hint(1), hint(2));
  assert.deepEqual(r.world.calls.map((c) => c.key), ["orch:send"]);
  assert.equal(r.fetches.length, 0);
  assert.ok(!r.logs.some((l) => /wake test/.test(l)));
});

test("a mixed batch: one mail, one confirmation, the same arguments as a batch of its own", async () => {
  const r = rig();
  await r.go(hint(1), testHint(2), hint(3));
  assert.equal(r.calls("orch:send").length, 1);
  assert.equal(r.fetches.length, 1);
  assert.equal(r.fetches[0].body.seq, 2);
  assert.equal(r.cursors[AGENT], 3);
});

test("while the proof waits, the cursor and the notified receipt are already there, and mail that arrives goes out once at its normal time", async () => {
  let release;
  const gate = new Promise((res) => (release = res));
  const r = rig({ spec: { bot_debounce_ms: 60_000 }, answers: { "orch:inbox": () => gate.then(() => inbox(row())) } });
  r.seat.onHints([testHint(4)]);
  await r.seat.chain;
  for (let i = 0; i < 20; i++) await new Promise((res) => setImmediate(res));
  assert.equal(r.cursors[AGENT], 4);
  assert.ok(r.receipts.some((x) => x.k === "notified" && x.message_id === "msg_1"));
  assert.equal(r.calls("orch:inbox").length, 1, "the question is still out");
  assert.equal(r.fetches.length, 0);
  // mail during the wait: waits for its own timer, never sooner, never twice
  r.seat.onHints([hint(5)]);
  await r.seat.chain;
  assert.equal(r.calls("orch:send").length, 1);
  assert.equal(r.timers.length, 1);
  assert.equal(r.timers[0].at - (r.clock.now - 0) > 0, true);
  release();
  await r.wake.drain();
  assert.equal(r.fetches.length, 1);
  const t = r.timers.shift();
  r.clock.now = t.at;
  t.fn();
  await r.seat.chain;
  assert.equal(r.calls("orch:send").length, 2, "the second mail goes out once");
  assert.equal(r.cursors[AGENT], 5);
  assert.deepEqual(sendArgs(r)[1].slice(0, 8), sendArgs(r)[0].slice(0, 8));
  assert.ok(!sendArgs(r)[1].includes("--chat"));
});

test("a refused mail: no question after it, no confirmation, the batch stays pending", async () => {
  const r = rig({ answers: { "orch:send": new Error("paused") } });
  await r.go(testHint(4));
  assert.deepEqual(r.after(), []);
  assert.equal(r.fetches.length, 0);
  assert.equal(r.cursors[AGENT], undefined);
  assert.equal(r.seat.queue.size, 1);
});

test("the agent's answer reaches the server first (409 as for a test that is over): one log line, no repeat, no further effect", async () => {
  const r = rig({ fetchAnswers: [json(409, { detail: "test_over" })] });
  await r.go(testHint(4));
  assert.equal(r.fetches.length, 1);
  assert.deepEqual(r.logs.filter((l) => /wake test/.test(l)), ["helper: wake test not confirmed: the server refused it (HTTP 409)"]);
  assert.equal(r.cursors[AGENT], 4);
  r.seat.lastNoticeAt = null;
  const before = r.world.calls.length;
  await r.go(testHint(9)); // the same test comes again: nothing new about it
  assert.equal(r.fetches.length, 1);
  assert.equal(r.world.calls.length, before + 1, "only the next mail, no look and no question");
  assert.equal(r.logs.filter((l) => /wake test/.test(l)).length, 1);
});

// ---- stop --------------------------------------------------------------------------------------

test("stop during c: the running question is cut off, no further question, no confirmation, and the stop does not wait", async () => {
  const gate = new Promise(() => {});
  const r = rig({ answers: { "orch:inbox": () => gate } });
  r.seat.onHints([testHint(4)]);
  await r.seat.chain;
  for (let i = 0; i < 20; i++) await new Promise((res) => setImmediate(res));
  const out = r.calls("orch:inbox");
  assert.equal(out.length, 1);
  assert.equal(out[0].opts.signal.aborted, false);
  const started = Date.now();
  r.seat.stop();
  await r.wake.drainFor(STOP_WAIT_MS);
  assert.ok(Date.now() - started < 1000, "does not wait for the 2 seconds");
  assert.equal(out[0].aborted, true, "the question that was out is cut off");
  assert.equal(r.calls("orch:inbox").length, 1, "no new question");
  assert.equal(r.calls("orch:run-show").length, 0);
  assert.equal(r.fetches.length, 0);
  assert.deepEqual(notConfirmed(r), []);
});

test("stop during d: no confirmation after the service has stopped, the question is cut off", async () => {
  const r = rig({ answers: { "orch:run-show": () => new Promise(() => {}) } });
  r.seat.onHints([testHint(4)]);
  await r.seat.chain;
  for (let i = 0; i < 30; i++) await new Promise((res) => setImmediate(res));
  const pending = r.calls("orch:run-show");
  assert.equal(pending.length, 1);
  r.seat.stop();
  await r.wake.drainFor(STOP_WAIT_MS);
  assert.equal(pending[0].aborted, true);
  assert.equal(r.fetches.length, 0);
  assert.deepEqual(notConfirmed(r), []);
});

test("an answer that arrives right as the seat stops sends nothing", async () => {
  let release;
  const gate = new Promise((res) => (release = res));
  const r = rig({ answers: { "orch:run-show": () => gate.then(() => OLD_RUN) } });
  r.seat.onHints([testHint(4)]);
  await r.seat.chain;
  for (let i = 0; i < 30; i++) await new Promise((res) => setImmediate(res));
  r.seat.stop();
  release();
  await r.wake.drain();
  assert.equal(r.fetches.length, 0);
});

test("drainFor: a receipt that never ends does not hold the stop longer than 2 seconds", async (t) => {
  assert.equal(STOP_WAIT_MS, 2000);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const wake = makeWakeReceipter({ api: "https://pot.example", tenant: "acme-pot", identity: () => ({ hostAgentId: HOST, key: KEY }), fetchImpl: () => new Promise(() => {}), sleep: async () => {} });
  const logs = [];
  wake.confirm({ seat: "s", agentId: AGENT, tests: [{ proofId: PROOF, messageId: "m", seq: 1 }], idle: true, log: (l) => logs.push(l) });
  let done = false;
  const p = wake.drainFor().then(() => (done = true));
  for (let i = 0; i < 5; i++) await Promise.resolve();
  t.mock.timers.tick(1999);
  for (let i = 0; i < 5; i++) await Promise.resolve();
  assert.equal(done, false, "not before the 2 seconds");
  t.mock.timers.tick(1);
  await p;
  assert.equal(done, true, "after the 2 seconds, although the receipt is still out");
  assert.deepEqual(logs, []);
});

// ---- readSmall ---------------------------------------------------------------------------------

test("readSmall: one large chunk is cut first and then copied: the kept memory is small", async () => {
  const stream = (chunks) => { let i = 0; let cancelled = false; return { s: new ReadableStream({ pull(c) { if (i < chunks.length) c.enqueue(chunks[i++]); else c.close(); }, cancel() { cancelled = true; } }), cancelled: () => cancelled }; };
  const realFrom = Buffer.from, realConcat = Buffer.concat;
  let copied = 0, concat = 0;
  Buffer.from = function (v, ...rest) { if (v instanceof Uint8Array) copied = Math.max(copied, v.byteLength); return realFrom.call(Buffer, v, ...rest); };
  Buffer.concat = (list, ...rest) => { concat = Math.max(concat, list.reduce((n, b) => n + b.length, 0)); return realConcat.call(Buffer, list, ...rest); };
  let kept, st;
  try {
    st = stream([new Uint8Array(1024 * 1024).fill(97)]);
    kept = await readSmall(new Response(st.s, { status: 409 }));
  } finally {
    Buffer.from = realFrom;
    Buffer.concat = realConcat;
  }
  assert.ok(copied <= 4096, `copied ${copied} bytes`);
  assert.ok(concat <= 4096, `kept ${concat} bytes`);
  assert.equal(Buffer.byteLength(kept), 4096);
  await new Promise((r) => setImmediate(r));
  assert.ok(st.cancelled());
});

test("readSmall: without a reader the answer is empty (no text() fallback)", async () => {
  let asked = false;
  assert.equal(await readSmall({ body: null, text: async () => { asked = true; return "{\"detail\":\"x\"}"; } }), "");
  assert.equal(asked, false);
  assert.equal(await readSmall({ body: { getReader: () => ({ read: async () => ({ done: false, value: "text" }), cancel: async () => {} }) } }), "");
});
