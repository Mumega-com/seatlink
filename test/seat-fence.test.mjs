import { test } from "node:test";
import assert from "node:assert/strict";
import { Seat } from "../lib/seat.mjs";
import { BotSeat } from "../lib/bot-seat.mjs";
import { toHint } from "../lib/hints.mjs";
import { createSeatlink } from "../lib/service.mjs";

// Seat side of the serve lock. After stop() a seat starts no NEW send, but a send that was issued
// while the lock verified and that Orca accepted still advances the cursor (#35 round 2, P1-C:
// otherwise every clean stop made the next server re-send the same mail).

const SPEC = { seat: "s1", harness: "claude", mupot_agent_id: "agent-1" };
const BOT_SPEC = { seat: "helper", harness: "claude", mupot_agent_id: "agent-2", delivery_kind: "bot", bot_id: "b1", bot_name: "helper", inbox_mode: "attached" };
const hint = (seq) => toHint({ id: `m${seq}`, seq, from_agent: "alpha", request_id: null });
const tick = () => new Promise((r) => setImmediate(r));

function terminalSeat({ sendPrompt, fence } = {}) {
  const cursors = {};
  const receipts = [];
  const sends = [];
  const orca = {
    async sendPrompt(handle, text) {
      sends.push(text);
      return sendPrompt ? sendPrompt() : { accepted: true, stages: ["turn_started"] };
    },
    async isIdle() { return true; },
  };
  const seat = new Seat({
    spec: SPEC, fleet: "f", live: true, orca,
    registry: { lookup: () => ({ handle: "term_1", tabId: "t", leafId: "l" }), rebind: async () => null },
    receipt: (kind, f) => receipts.push({ kind, ...f }),
    setCursor: (id, seq) => (cursors[id] = seq),
    log() {},
    ...(fence ? { fence } : {}),
  });
  seat.status = "done";
  return { seat, cursors, receipts, sends };
}
function botSeat({ sendMail, fence } = {}) {
  const sends = [];
  const cursors = {};
  const seat = new BotSeat({
    spec: BOT_SPEC, fleet: "f", live: true,
    orca: { async sendMail(a) { sends.push(a); return sendMail ? sendMail() : { accepted: true, verified: true, messageId: "x" }; } },
    registry: { lookup: () => null }, receipt() {}, setCursor: (id, seq) => (cursors[id] = seq), log() {},
    ...(fence ? { fence } : {}),
  });
  return { seat, sends, cursors };
}

test("P1-C regression: a terminal send Orca accepted during a clean stop still advances the cursor (the next server does not re-send it)", async () => {
  let release;
  const { seat, cursors, receipts, sends } = terminalSeat({ sendPrompt: () => new Promise((r) => (release = r)) });
  seat.onHints([hint(8)]);
  await tick();
  assert.equal(sends.length, 1, "send in flight");
  seat.stop();
  release({ accepted: true, stages: ["turn_started"] });
  await seat.chain;
  assert.equal(cursors["agent-1"], 8);
  assert.equal(receipts.filter((r) => r.kind === "notified").length, 1);
  assert.equal(seat.queue.size, 0);
});

test("P1-C regression: a bot send Orca accepted during a clean stop still advances the cursor", async () => {
  let release;
  const { seat, cursors, sends } = botSeat({ sendMail: () => new Promise((r) => (release = r)) });
  seat.onHints([hint(5)]);
  await tick();
  assert.equal(sends.length, 1);
  seat.stop();
  release({ accepted: true, verified: true, messageId: "m" });
  await seat.chain;
  assert.equal(cursors["agent-2"], 5);
});

test("a refused send during a stop does not advance the cursor and schedules nothing", async () => {
  let release;
  const { seat, cursors } = botSeat({ sendMail: () => new Promise((r) => (release = r)) });
  seat.onHints([hint(6)]);
  await tick();
  seat.stop();
  release({ accepted: false });
  await seat.chain;
  assert.equal(cursors["agent-2"], undefined);
  assert.equal(seat.timer, null);
});

test("after stop() a terminal seat starts no new send", async () => {
  const { seat, sends, cursors } = terminalSeat();
  seat.stop();
  seat.onHints([hint(9)]);
  seat.onStatus("done");
  await seat.chain;
  assert.equal(sends.length, 0);
  assert.equal(cursors["agent-1"], undefined);
});

test("after stop() a bot seat starts no new send", async () => {
  const { seat, sends } = botSeat();
  seat.stop();
  seat.onHints([hint(9)]);
  await seat.chain;
  assert.equal(sends.length, 0);
});

test("a seat whose serve lock does not verify sends nothing and keeps its mail pending", async () => {
  const t = terminalSeat({ fence: () => false });
  t.seat.onHints([hint(3)]);
  await t.seat.chain;
  assert.equal(t.sends.length, 0);
  assert.equal(t.seat.queue.size, 1);
  const b = botSeat({ fence: () => { throw new Error("EIO"); } }); // a throwing check fails closed
  b.seat.onHints([hint(4)]);
  await b.seat.chain;
  assert.equal(b.sends.length, 0);
  assert.equal(b.cursors["agent-2"], undefined);
  b.seat.stop();
});

function service({ sendPrompt, fence } = {}) {
  const config = { fleets: [{ name: "f", host: "mac", mode: "live", transport: "channel", auth_mode: "oauth-harness", host_agent_id: "h", host_key_file: "/nonexistent", seats: [SPEC] }] };
  const cursors = {};
  const sends = [];
  const svc = createSeatlink({
    config, host: "mac", log() {}, ...(fence ? { fence } : {}),
    orca: { async sendPrompt(h, t) { sends.push(t); return sendPrompt ? sendPrompt() : { accepted: true }; }, async isIdle() { return true; } },
    state: { getCursor: () => 0, setCursor: (id, seq) => (cursors[id] = seq), receipt() {} },
    registry: { lookup: () => ({ handle: "term_1", tabId: "t", leafId: "l" }), seatForPane: () => null, rebind: async () => null },
    herdrRunning: () => false, alerter: { alert() {}, clear() {} },
  });
  const seat = svc.seats.get("s1");
  seat.status = "done";
  return { svc, seat, cursors, sends };
}

test("service.stop() drains: it resolves only after the in-flight send settles, and that accepted send advances the cursor", async () => {
  let release;
  const { svc, seat, cursors } = service({ sendPrompt: () => new Promise((r) => (release = r)) });
  seat.onHints([hint(8)]);
  await tick();
  let drained = false;
  const stopping = svc.stop();
  assert.equal(typeof stopping?.then, "function");
  stopping.then(() => (drained = true));
  await tick();
  assert.equal(drained, false, "stop resolved while a send was still in flight");
  release({ accepted: true, stages: ["turn_started"] });
  await stopping;
  assert.equal(cursors["agent-1"], 8);
});

test("createSeatlink passes its fence to every seat", async () => {
  const { svc, seat, sends } = service({ fence: () => false });
  seat.onHints([hint(1)]);
  await seat.chain;
  assert.equal(sends.length, 0);
  await svc.stop();
});
