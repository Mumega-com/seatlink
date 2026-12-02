import { test } from "node:test";
import assert from "node:assert/strict";
import { createSeatlink } from "../lib/service.mjs";
import { makeFlightReporter } from "../lib/flights.mjs";

// PR #35 Codex P2 at bbe957d3 (service.mjs:316): a clean stop drains flight ticks before the serve
// lock is released, and a tick that outlives its lock neither calls Mupot nor writes flights.json.

const deferred = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };
const settle = () => new Promise((r) => setImmediate(r));

function service(flightReporter) {
  return createSeatlink({
    config: { fleets: [], stream_watch_ms: 0 }, host: "mac", log() {}, orca: {},
    state: { getCursor: () => 0, setCursor() {}, receipt() {} },
    registry: { lookup: () => null, seatForPane: () => null, rebind: async () => null },
    herdrRunning: () => false, alerter: { alert() {}, clear() {} }, flightReporter,
  });
}

test("service.mjs:316: service.stop() resolves only after an in-flight flight tick settles", async () => {
  const d = deferred();
  let ticks = 0;
  const svc = service({ tick: () => { ticks++; return d.promise; } });
  svc.tickFlights(); // e.g. awaiting Orca's worker list or a Mupot response
  let drained = false;
  const stopping = svc.stop().then(() => { drained = true; });
  await settle();
  assert.equal(drained, false, "stop resolved (and the lock would be released) while a flight tick was still running");
  d.resolve({ started: 0, landed: 0, errors: 0 });
  await stopping;
  assert.equal(drained, true);
  assert.equal(ticks, 1);
});

test("service.mjs:316: after stop() no new flight tick starts, from events or the headless timer", async () => {
  let ticks = 0;
  const svc = service({ tick: async () => { ticks++; return {}; } });
  await svc.stop();
  svc.onAgentStatus({ paneKey: "p", worktreeId: "w", state: "done" });
  await svc.tickFlights();
  assert.equal(ticks, 0);
});

const TXT = "Do thing\nmupot-agent:agent-helper\nmupot-task:11111111-2222-3333-4444-555555555555\n";
test("service.mjs:316: a flight tick that loses its serve lock mid-way makes no Mupot call and does not overwrite flights.json", async () => {
  const text = deferred();
  const calls = [];
  const saves = [];
  let verified = true;
  let disk = { ctx_new: { flight_id: "f-new-holder", landed: false } }; // what the NEW holder saved meanwhile
  const reporter = makeFlightReporter({
    orca: {
      listWorkers: async () => ({ workers: [{ dispatchId: "ctx_old", taskId: "t1", state: "ready", outcome: "in_progress", liveness: "live", agent: "claude", host: "local" }] }),
      workerTaskText: () => text.promise,
    },
    api: "https://x", tenant: "t", hostAgentId: "h", key: "unused", agentId: "agent-helper",
    store: { load: () => structuredClone({}), save: (v) => { saves.push(v); disk = structuredClone(v); } },
    call: async (a) => { calls.push(a.op); return { ok: true, flight_id: "f-old", live: true }; },
    fence: () => verified,
  });
  const ticking = reporter.tick({ force: true }); // awaiting the task read
  await settle();
  verified = false; // the lock was lost (or released) while it waited
  text.resolve(TXT);
  const out = await ticking;
  assert.deepEqual(calls, [], "a fenced tick still called Mupot");
  assert.deepEqual(saves, [], "a fenced tick still wrote flights.json");
  assert.deepEqual(disk, { ctx_new: { flight_id: "f-new-holder", landed: false } });
  assert.equal(out.errors, 1);
  // With the lock verified, the same tick reports as before.
  verified = true;
  const ok = await reporter.tick({ force: true });
  assert.equal(ok.started, 1);
  assert.deepEqual(calls, ["start"]);
});
