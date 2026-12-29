import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import os from 'node:os';
import path from 'node:path';

// Evaluate the actual scheduler entry with only external imports replaced. No service,
// subprocess, real notifier, credential read or timer runs from this fixture.
function runner({ withToken, firstThrows = false, verified = true }) {
  const calls = [], timers = [], logs = [];
  const notify = async () => ({ ok: true });
  let options;
  const seats = new Map(['a', 'b'].map(name => [name, { name, agent: `agent-${name}`, live: true, opts: { orcaMail: true }, spec: withToken ? { mupot_token_file: 'fixture-only' } : {} }]));
  const service = { seats, start: async () => {}, stop() {} };
  const source = fs.readFileSync(new URL('../run-headless.mjs', import.meta.url), 'utf8').replace(/^import .*;\n/gm, '');
  vm.runInNewContext(source, {
    makeHealthWriter: () => ({ tick() {} }), currentVersion: () => "test", // 0.2.0 status snapshot (lib/health.mjs)
    thisHost: () => "test-host", hasManagedFleet: () => false, grantReloadEnabled: () => false, watchGrantReload: async () => {}, loadHostKey: () => null, // 0.2.2: no init fleet here, so no bot lookup (lib/grant-watch.mjs)
    resolveHerdrSeatsFile: () => null, resolveNotifyScript: () => null, makeAlerter: () => ({ alert() {}, clear() {} }), // 0.2.0 config keys (lib/local-paths.mjs)
    os, path, createApprovalCache: () => ({ ask: async () => null }), createSeatlink: () => service, herdrServedUuids: () => [],
    makeOrcaGate: () => ({ orca: async () => null, problem: () => null }), resolveOrcaCli: () => 'orca', makeOrca: () => ({}), makeRegistry: () => ({ lookup: name => ({ handle: `term-${name}` }) }),
    probeSeats() {}, makeStatusReporter: () => ({}), clampStatusInterval: () => 0,
    makeOrcaMailBridge: opts => { options = opts; return { pass: async args => { calls.push(args); if (firstThrows && args.seat === 'a') throw new Error('fixture state write failed'); } }; },
    clampFlightTick: () => 20000, makeOperatorNotifier: () => notify, makeSpool: () => { throw new Error('unexpected spool'); },
    makeServeLock: () => ({ release() {}, verify: () => verified }), guardServe: ({ onServe }) => { onServe(); return { stop() {} }; }, serveLockEnabled: () => verified === false,
    LOG_FILE: 'unused', appendLine() {}, loadConfig: () => ({}),
    process: { on() {}, exit() { throw new Error('unexpected exit'); } },
    console: { log: m => logs.push(m) },
    setInterval: callback => { timers.push(callback); },
  });
  return { calls, options, notify, logs, tick: timers[1] };
}

test('headless mail tick wires the separate notifier and inspects enabled seats without a Mupot token', async () => {
  const r = runner({ withToken: false });
  await r.tick();
  assert.equal(r.options.notifyOperator, r.notify);
  assert.deepEqual(r.calls.map(x => x.seat), ['a', 'b']);
  assert.equal(r.calls[0].tokenFile, undefined);
});

test('a state write failure for one headless seat does not abort the other seat', async () => {
  const r = runner({ withToken: true, firstThrows: true });
  await r.tick();
  assert.deepEqual(r.calls.map(x => x.seat), ['a', 'b']);
  assert.equal(r.logs.some(m => m.includes('a') && m.includes('mail pass error')), true);
});

test('the headless mail pass is fenced: nothing is sent once the serve lease is not verified (gate #35 P1-2)', async () => {
  const r = runner({ withToken: true, verified: false });
  await r.tick();
  assert.deepEqual(r.calls, []);
});
