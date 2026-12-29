import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import os from 'node:os';
import path from 'node:path';
import { createSeatlink } from '../lib/service.mjs';
import { makeFlightReporter, clampFlightTick, FLIGHT_TICK_DEFAULT_MS, FLIGHT_TICK_MIN_MS } from '../lib/flights.mjs';

// The headless runner (systemd `node run-headless.mjs`) gets no Orca agent.status.changed events,
// so before 0.1.10 a worker that started or settled after startup was never reported as a flight.
const TXT = 'Do thing\nmupot-agent:agent-helper\nmupot-task:11111111-2222-3333-4444-555555555555\n';

function fakeReporter(workers) {
  const calls = [];
  let mem = {};
  let clock = 1_000_000;
  const reporter = makeFlightReporter({
    orca: { listWorkers: async () => ({ workers: workers.list }), workerTaskText: async () => TXT },
    api: 'https://x', tenant: 't', hostAgentId: 'host1', key: 'unused', agentId: 'agent-helper',
    store: { load: () => mem, save: (v) => { mem = structuredClone(v); } },
    now: () => clock, // the real minGapMs (5s) stays on: each timer fire advances the clock by its interval
    call: async ({ op, clientRequestId, body }) => {
      calls.push({ op, clientRequestId, body });
      return op === 'start' ? { ok: true, flight_id: `f-${clientRequestId}`, live: true } : { ok: true, flight_id: body.flight_id };
    },
  });
  return { reporter, calls, advance: (ms) => { clock += ms; } };
}

// Evaluate the actual run-headless.mjs with only its imports replaced. createSeatlink is the real
// service, given a fake flight reporter; every other slice is stubbed out.
function runHeadless({ config = {}, reporter }) {
  const timers = [];
  let started;
  const source = fs.readFileSync(new URL('../run-headless.mjs', import.meta.url), 'utf8').replace(/^import .*;\n/gm, '');
  vm.runInNewContext(source, {
    makeHealthWriter: () => ({ tick() {} }), currentVersion: () => "test", // 0.2.0 status snapshot (lib/health.mjs)
    thisHost: () => "test-host", hasManagedFleet: () => false, grantReloadEnabled: () => false, watchGrantReload: async () => {}, loadHostKey: () => null, // 0.2.2: no init fleet here, so no bot lookup (lib/grant-watch.mjs)
    resolveHerdrSeatsFile: () => null, resolveNotifyScript: () => null, makeAlerter: () => ({ alert() {}, clear() {} }), // 0.2.0 config keys (lib/local-paths.mjs)
    os, path, createApprovalCache: () => ({ ask: async () => null }), // 0.2.5
    createSeatlink: (opts) => {
      const s = createSeatlink({ ...opts, herdrRunning: () => false, flightReporter: reporter, alerter: () => {} });
      const start = s.start.bind(s);
      s.start = () => (started = start());
      return s;
    },
    herdrServedUuids: () => null,
    makeOrcaGate: () => ({ orca: async () => null, problem: () => null }), resolveOrcaCli: () => 'orca', makeOrca: () => ({}), makeRegistry: () => ({ lookup: () => null }),
    probeSeats() {}, makeStatusReporter: () => ({}), clampStatusInterval: () => 0,
    makeOrcaMailBridge: () => ({ pass: async () => {} }), makeOperatorNotifier: () => async () => ({ ok: true }),
    makeSpool: () => { throw new Error('unexpected spool'); },
    clampFlightTick,
    makeServeLock: () => ({ release() {}, verify: () => true }), guardServe: ({ onServe }) => { onServe(); return { stop() {} }; }, serveLockEnabled: () => false,
    LOG_FILE: 'unused', appendLine() {}, loadConfig: () => ({ fleets: [], stream_watch_ms: 0, ...config }),
    process: { on() {}, exit() { throw new Error('unexpected exit'); } },
    console: { log() {} },
    setInterval: (cb, ms) => { timers.push({ cb, ms }); },
  });
  return { timers, started: () => started };
}

// Fire every interval the runner registered once (probe, mail, flights...), as if `ms` had passed.
async function fireAll(timers, advance, ms = FLIGHT_TICK_DEFAULT_MS) {
  advance(ms);
  for (const t of timers) await t.cb();
}

test('headless: a worker that goes in_progress after start gets a flight start; when it settles it lands', async () => {
  const workers = { list: [] };
  const f = fakeReporter(workers);
  const h = runHeadless({ reporter: f.reporter });
  await h.started();
  assert.deepEqual(f.calls, [], 'nothing to report at startup');

  // Orca's real concise rows: running = state "ready" + outcome "in_progress"; settled = state only.
  workers.list = [{ dispatchId: 'ctx_late', taskId: 'task_1', state: 'ready', outcome: 'in_progress', liveness: 'live', agent: 'claude', host: 'local' }];
  await fireAll(h.timers, f.advance);
  assert.deepEqual(f.calls.map((c) => [c.op, c.clientRequestId]), [['start', 'ctx_late']]);
  assert.deepEqual(f.calls[0].body.task_ids, ['11111111-2222-3333-4444-555555555555']);

  await fireAll(h.timers, f.advance);
  assert.equal(f.calls.length, 1, 'still in progress: no second start, no land');

  workers.list = [{ dispatchId: 'ctx_late', taskId: 'task_1', state: 'succeeded', liveness: 'live', agent: 'claude', host: 'local' }];
  await fireAll(h.timers, f.advance);
  assert.deepEqual(f.calls.map((c) => c.op), ['start', 'land']);
  assert.deepEqual(f.calls[1].body, { flight_id: 'f-ctx_late', outcome: 'succeeded' });
});

test('headless: a worker that settles as failed lands failed', async () => {
  const workers = { list: [] };
  const f = fakeReporter(workers);
  const h = runHeadless({ reporter: f.reporter });
  await h.started();
  workers.list = [{ dispatchId: 'ctx_x', outcome: 'in_progress', host: 'local' }];
  await fireAll(h.timers, f.advance);
  workers.list = [{ dispatchId: 'ctx_x', outcome: 'cancelled', host: 'local' }];
  await fireAll(h.timers, f.advance);
  assert.deepEqual(f.calls.map((c) => [c.op, c.body.outcome ?? null]), [['start', null], ['land', 'failed']]);
});

test('headless: flight tick interval comes from flight_tick_ms (default 20000, floor 5000)', () => {
  const intervals = (config) => {
    const f = fakeReporter({ list: [] });
    const h = runHeadless({ config, reporter: f.reporter });
    return h.timers.map((t) => t.ms);
  };
  // probe (20000) and mail (60000) are always registered; the flight timer is the extra one.
  assert.deepEqual(intervals({}), [20000, 60000, FLIGHT_TICK_DEFAULT_MS]);
  assert.deepEqual(intervals({ flight_tick_ms: 45000 }), [20000, 60000, 45000]);
  assert.deepEqual(intervals({ flight_tick_ms: 1000 }), [20000, 60000, FLIGHT_TICK_MIN_MS]);
});

test('headless: no flight timer when flight reporting is off', () => {
  const timers = [];
  const source = fs.readFileSync(new URL('../run-headless.mjs', import.meta.url), 'utf8').replace(/^import .*;\n/gm, '');
  vm.runInNewContext(source, {
    makeHealthWriter: () => ({ tick() {} }), currentVersion: () => "test", // 0.2.0 status snapshot (lib/health.mjs)
    thisHost: () => "test-host", hasManagedFleet: () => false, grantReloadEnabled: () => false, watchGrantReload: async () => {}, loadHostKey: () => null, // 0.2.2: no init fleet here, so no bot lookup (lib/grant-watch.mjs)
    resolveHerdrSeatsFile: () => null, resolveNotifyScript: () => null, makeAlerter: () => ({ alert() {}, clear() {} }), // 0.2.0 config keys (lib/local-paths.mjs)
    os, path, createApprovalCache: () => ({ ask: async () => null }), // 0.2.5
    createSeatlink: (opts) => createSeatlink({ ...opts, herdrRunning: () => false, alerter: () => {} }),
    herdrServedUuids: () => null, makeOrcaGate: () => ({ orca: async () => null, problem: () => null }), resolveOrcaCli: () => 'orca', makeOrca: () => ({}), makeRegistry: () => ({ lookup: () => null }),
    probeSeats() {}, makeStatusReporter: () => ({}), clampStatusInterval: () => 0,
    makeOrcaMailBridge: () => ({ pass: async () => {} }), makeOperatorNotifier: () => async () => ({ ok: true }),
    makeSpool: () => { throw new Error('unexpected spool'); }, clampFlightTick,
    makeServeLock: () => ({ release() {}, verify: () => true }), guardServe: ({ onServe }) => { onServe(); return { stop() {} }; }, serveLockEnabled: () => false,
    LOG_FILE: 'unused', appendLine() {}, loadConfig: () => ({ fleets: [], stream_watch_ms: 0 }),
    process: { on() {}, exit() { throw new Error('unexpected exit'); } }, console: { log() {} },
    setInterval: (cb, ms) => { timers.push(ms); },
  });
  assert.deepEqual(timers, [20000, 60000]);
});

test('clampFlightTick: unset, zero, negative or garbage -> default; below floor -> floor; capped below the setInterval overflow', () => {
  assert.equal(clampFlightTick(undefined), 20000);
  assert.equal(clampFlightTick(0), 20000);
  assert.equal(clampFlightTick(-5), 20000);
  assert.equal(clampFlightTick('nope'), 20000);
  assert.equal(clampFlightTick(Infinity), 20000);
  assert.equal(clampFlightTick(4999), 5000);
  assert.equal(clampFlightTick('30000'), 30000);
  assert.ok(clampFlightTick(1e12) <= 2 ** 31 - 1);
});

test('service.tickFlights ticks the reporter (not forced); a no-op without flight reporting', async () => {
  const ticks = [];
  const reporter = { tick: async (o) => { ticks.push(o ?? {}); return { started: 0, landed: 0, errors: 0 }; } };
  const svc = createSeatlink({ config: { fleets: [] }, orca: {}, log() {}, herdrRunning: () => false, flightReporter: reporter, alerter: () => {} });
  assert.equal(svc.flightsEnabled, true);
  assert.deepEqual(await svc.tickFlights(), { started: 0, landed: 0, errors: 0 });
  assert.deepEqual(ticks, [{}]);

  const off = createSeatlink({ config: { fleets: [] }, orca: {}, log() {}, herdrRunning: () => false, alerter: () => {} });
  assert.equal(off.flightsEnabled, false);
  assert.equal(await off.tickFlights(), null);
});

test('service.tickFlights never rejects, even if the reporter throws', async () => {
  const reporter = { tick: async () => { throw new Error('boom'); } };
  const svc = createSeatlink({ config: { fleets: [] }, orca: {}, log() {}, herdrRunning: () => false, flightReporter: reporter, alerter: () => {} });
  assert.deepEqual(await svc.tickFlights(), { errors: 1 });
});

test('plugin path unchanged: onAgentStatus still ticks the reporter', async () => {
  const ticks = [];
  const reporter = { tick: async (o) => { ticks.push(o ?? {}); return {}; } };
  const svc = createSeatlink({ config: { fleets: [] }, orca: {}, log() {}, herdrRunning: () => false, flightReporter: reporter, alerter: () => {} });
  svc.onAgentStatus({ paneKey: 'x:y', worktreeId: 'w', state: 'done' });
  assert.deepEqual(ticks, [{}]);
});
