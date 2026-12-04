// 0.2.2: the headless runner serves the bots mupot approved for this computer (found by name, in
// memory), and restarts itself (exit 76) when new bots are approved while it waits. Evaluates the
// real run-headless.mjs with only its imports replaced.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import os from 'node:os';
import path from 'node:path';

const fileConfig = { mupot_tenant: 'mumega', fleets: [{ name: 'seatlink-guestbox', managed_by: 'seatlink init', host: 'guestbox', seats: [] }] };
const withBot = { ...fileConfig, fleets: [{ ...fileConfig.fleets[0], host_agent_id: '11111111-2222-4333-8444-555555555555', seats: [{ seat: 'juniper', mupot_agent_id: '22222222-3333-4444-8555-666666666666' }] }] };

function runner({ managed = true, granted, changeTo = null }) {
  const logs = [], exits = [], events = [];
  let createdWith = null;
  const service = { seats: new Map(), start: async () => {}, stop: async () => { events.push('stop'); } };
  const source = fs.readFileSync(new URL('../run-headless.mjs', import.meta.url), 'utf8').replace(/^import .*;\n/gm, '');
  vm.runInNewContext(source, {
    makeHealthWriter: () => ({ tick() {} }), currentVersion: () => 'test',
    thisHost: () => 'guestbox', hasManagedFleet: () => managed,
    resolveGrantedSeats: async ({ config }) => { assert.equal(config, fileConfig, 'asked with the file as written'); return granted; },
    describeGrants: () => 'approved bots found by name: Juniper',
    watchGrants: async ({ onChange, current }) => { events.push(['watch', current.state]); if (changeTo) await onChange(changeTo); },
    RESTART_CODE: 76, listBots: async () => ({ ok: true, bots: [] }), runCommand() {}, resolveOrcaCli: () => 'orca', abortableSleep: async () => {},
    fetch: async () => { throw new Error('no network in this fixture'); },
    resolveHerdrSeatsFile: () => null, resolveNotifyScript: () => null, makeAlerter: () => ({ alert() {}, clear() {} }),
    os, path, createSeatlink: (opts) => { createdWith = opts.config; return service; }, herdrServedUuids: () => [],
    makeOrca: () => ({}), makeRegistry: () => ({ lookup: () => null }),
    probeSeats() {}, makeStatusReporter: () => ({}), clampStatusInterval: () => 0,
    makeOrcaMailBridge: () => ({ pass: async () => {} }), clampFlightTick: () => 20000, makeOperatorNotifier: () => async () => ({ ok: true }),
    makeSpool: () => { throw new Error('unexpected spool'); },
    makeServeLock: () => ({ release() {}, verify: () => true }), guardServe: ({ onServe }) => { onServe(); return { stop() {} }; }, serveLockEnabled: () => false,
    LOG_FILE: 'unused', appendLine() {}, loadConfig: () => fileConfig,
    process: { on() {}, once() {}, exit(code) { exits.push(code); } },
    console: { log: (m) => logs.push(m) },
    setInterval() {}, AbortController,
  });
  return { logs, exits, events, created: () => createdWith };
}

const settle = () => new Promise((r) => setTimeout(r, 20));

test('an init fleet: the runner serves the seats found from the grants, in memory', async () => {
  const r = runner({ granted: { state: 'approved', config: withBot, granted: [{}], added: ['Juniper'], ambiguous: [], unmatched: [] } });
  await settle();
  assert.equal(r.created(), withBot);
  assert.ok(r.logs.some((l) => l.includes('approved bots found by name: Juniper')));
  assert.deepEqual(r.exits, []);
});

test('while waiting, newly approved bots stop the service and exit 76 so the service manager restarts it', async () => {
  const r = runner({ granted: { state: 'approved', config: fileConfig, granted: [], added: [], ambiguous: [], unmatched: [] }, changeTo: { added: ['Juniper'] } });
  await settle();
  assert.equal(r.created(), fileConfig);
  assert.deepEqual(r.events, [['watch', 'approved'], 'stop']);
  assert.deepEqual(r.exits, [76]);
  assert.ok(r.logs.some((l) => l.includes('mupot approved Juniper: restarting to wake them')));
});

test('no init fleet on this computer: served at once as written, nothing is looked up or watched', async () => {
  const r = runner({ managed: false, granted: null });
  assert.equal(r.created(), fileConfig, 'synchronous, as before 0.2.2');
  await settle();
  assert.deepEqual(r.events, []);
});
