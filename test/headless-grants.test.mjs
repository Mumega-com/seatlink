// 0.2.2: the headless runner serves the bots mupot approved for this computer (found by name, in
// memory), and restarts itself (exit 76) when new bots are approved while it waits. Evaluates the
// real run-headless.mjs with only its imports replaced.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { makeApprovalReasonLog } from '../lib/approval-link.mjs';
import os from 'node:os';
import path from 'node:path';

const fileConfig = { mupot_tenant: 'mumega', fleets: [{ name: 'seatlink-guestbox', managed_by: 'seatlink init', host: 'guestbox', seats: [] }] };
const withBot = { ...fileConfig, fleets: [{ ...fileConfig.fleets[0], host_agent_id: '11111111-2222-4333-8444-555555555555', seats: [{ seat: 'juniper', mupot_agent_id: '22222222-3333-4444-8555-666666666666' }] }] };

function runner({ managed = true, granted, changeTo = null, reload = false, reloadWatch = null }) {
  const logs = [], exits = [], events = [];
  let createdWith = null;
  const asked = [];
  const service = { seats: new Map(), start: async () => {}, stop: async () => { events.push('stop'); } };
  const source = fs.readFileSync(new URL('../run-headless.mjs', import.meta.url), 'utf8').replace(/^import .*;\n/gm, '');
  vm.runInNewContext(source, {
    makeHealthWriter: () => ({ tick() {} }), currentVersion: () => 'test',
    thisHost: () => 'guestbox', hasManagedFleet: () => managed,
    grantReloadEnabled: () => reload, loadHostKey: () => null,
    watchGrantReload: async (args) => { events.push(['reload', args.current.state]); if (reloadWatch) await reloadWatch(args); },
    resolveGrantedSeats: async (args) => { const { config } = args; asked.push(args); assert.equal(config, fileConfig, 'asked with the file as written'); return granted; },
    describeGrants: (g) => (g.approval ? `link: ${g.approval.url}` : 'approved bots found by name: Juniper'),
    watchGrants: async ({ onChange, current }) => { events.push(['watch', current.state]); if (changeTo) await onChange(changeTo); },
    createApprovalCache: () => ({ ask: async () => null }), // 0.2.5: the open approval link, kept in memory
    makeApprovalReasonLog, // 0.2.6: the real one-line-per-change log
    RESTART_CODE: 76, listBots: async () => ({ ok: true, bots: [] }), runCommand() {}, resolveOrcaCli: () => 'orca', abortableSleep: async () => {},
    fetch: async () => { throw new Error('no network in this fixture'); },
    resolveHerdrSeatsFile: () => null, resolveNotifyScript: () => null, makeAlerter: () => ({ alert() {}, clear() {} }),
    os, path, createSeatlink: (opts) => { createdWith = opts.config; return service; }, herdrServedUuids: () => [],
    makeOrcaGate: () => ({ orca: async () => null, problem: () => null }), resolveOrcaCli: () => 'orca', makeOrca: () => ({}), makeRegistry: () => ({ lookup: () => null }),
    probeSeats() {}, makeStatusReporter: () => ({}), clampStatusInterval: () => 0,
    makeOrcaMailBridge: () => ({ pass: async () => {} }), clampFlightTick: () => 20000, makeOperatorNotifier: () => async () => ({ ok: true }),
    makeSpool: () => { throw new Error('unexpected spool'); },
    makeServeLock: () => ({ release() {}, verify: () => true }), guardServe: ({ onServe }) => { onServe(); return { stop() {} }; }, serveLockEnabled: () => false,
    LOG_FILE: 'unused', appendLine() {}, loadConfig: () => fileConfig,
    process: { on() {}, once() {}, exit(code) { exits.push(code); } },
    console: { log: (m) => logs.push(m) },
    setInterval() {}, AbortController,
  });
  return { logs, exits, events, asked, created: () => createdWith };
}

// The runner's log lines carry a [timestamp] prefix.
const said = (r) => r.logs.map((l) => l.replace(/^\[[^\]]+\] /, '')).filter((l) => l.startsWith('approval link not'));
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

test('0.2.5: the approval link is asked for in the background: serving starts first, the link is logged when it arrives', async () => {
  let release;
  const approvalPending = new Promise((res) => (release = res));
  const r = runner({ granted: { state: 'waiting', reason: 'not_enrolled', config: fileConfig, approval: null, approvalPending } });
  await settle();
  assert.equal(r.asked[0].deferApproval, true, 'the runner does not wait for the door');
  assert.equal(r.created(), fileConfig, 'serving started while the door is still thinking');
  assert.equal(r.logs.filter((l) => l.includes('link:')).length, 0);
  release({ ok: true, url: 'https://mupot.mumega.com/computers/approve/creq_x' });
  await settle();
  assert.equal(r.logs.filter((l) => l.includes('link: https://mupot.mumega.com/computers/approve/creq_x')).length, 1);
});

test('0.2.6: the runner logs why there is no approval link, once per reason, and never the link or the code', async () => {
  for (const [approval, want] of [
    [{ ok: false, reason: 'already_enrolled', status: 409 }, 'approval link not made: already_enrolled (HTTP 409)'],
    [{ ok: false, reason: 'unavailable', status: 503 }, 'approval link not made: unavailable (HTTP 503)'],
    [{ ok: false, reason: 'no_bot_list' }, "approval link not asked: Orca's bots could not be listed"],
  ]) {
    const r = runner({ granted: { state: 'waiting', reason: 'not_enrolled', config: fileConfig, approval: null, approvalPending: Promise.resolve(approval) } });
    await settle();
    assert.deepEqual(said(r), [want]);
  }
  // a link is not a refusal: no line
  const ok = runner({ granted: { state: 'waiting', reason: 'not_enrolled', config: fileConfig, approval: null, approvalPending: Promise.resolve({ ok: true, url: 'https://mupot.mumega.com/computers/approve/creq_x', code: 'ABCD-EFGH' }) } });
  await settle();
  assert.deepEqual(said(ok), []);
  // not approved-and-waiting for another reason (say the network): the door was not asked, so nothing to say about it
  const other = runner({ granted: { state: 'waiting', reason: 'clock', config: fileConfig, approval: null, approvalPending: Promise.resolve(null) } });
  await settle();
  assert.deepEqual(said(other), []);
});

test('grant_reload on: the runner maps explicitly at start and runs the reload loop instead of the restart watch', async () => {
  const r = runner({ reload: true, granted: { state: 'approved', config: withBot, granted: [{}], added: ['Juniper'], ambiguous: [], unmatched: [] } });
  await settle();
  assert.equal(r.asked[0].explicit, true, 'start asks for explicit mapping only');
  assert.deepEqual(r.events, [['reload', 'approved']], 'no restart watcher');
  assert.deepEqual(r.exits, []);
});

test('grant_reload on: each pass resolves explicitly; only past the socket cap does the runner restart (exit 76)', async () => {
  let passArgs = null;
  const r = runner({
    reload: true,
    granted: { state: 'approved', config: withBot, granted: [{}], added: [], ambiguous: [], unmatched: [] },
    reloadWatch: async (args) => {
      await args.resolve();
      passArgs = r.asked.at(-1);
      await args.onRestart({ restart: true });
    },
  });
  await settle();
  assert.equal(passArgs.explicit, true);
  assert.equal(passArgs.deferApproval, undefined, 'a pass waits for its own answer');
  assert.deepEqual(r.events, [['reload', 'approved'], 'stop']);
  assert.deepEqual(r.exits, [76]);
});

test('grant_reload off: the runner is exactly 0.2.6 (by-name start, restart watch)', async () => {
  const r = runner({ granted: { state: 'approved', config: withBot, granted: [{}], added: ['Juniper'], ambiguous: [], unmatched: [] } });
  await settle();
  assert.equal(r.asked[0].explicit, false);
  assert.deepEqual(r.events, [['watch', 'approved']]);
});
