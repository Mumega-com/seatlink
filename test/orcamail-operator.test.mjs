import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeOrcaMailBridge, retryFileForSeat } from '../lib/orcamail.mjs';

const stored = id => new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { structuredContent: { id: id || 'stored', to: 'agent' } } }), { status: 200 });
function rig(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'operator-policy-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cursorFile = path.join(dir, 'cursor.json'), tokenFile = path.join(dir, 'fixture');
  fs.writeFileSync(tokenFile, 'fixture', { mode: 0o600 });
  const r = { cursorFile, tokenFile, source: [], sent: [], alerts: [], clock: 0, fail: true };
  r.args = { seat: 'seat', handle: 'term', agent: 'agent', tokenFile, live: true };
  r.options = { api: 'https://fixture.invalid', cursorFile, gapFile: path.join(dir, 'gap.json'),
    orca: { orchestrationInbox: async () => r.source }, now: () => r.clock,
    notifyOperator: async event => { r.alerts.push(event); return { ok: true, id: 'telegram-42' }; },
    fetchImpl: async (_url, init) => {
      const a = JSON.parse(init.body).params.arguments;
      r.sent.push(a);
      return r.fail ? new Response('unavailable', { status: 404 }) : stored(a.request_id);
    },
  };
  r.retry = retryFileForSeat(cursorFile, 'seat');
  r.hold = `${r.retry}.hold.json`;
  r.alertFile = `${r.retry}.operator.json`;
  r.row = (id, sequence) => ({ id, sequence, to_handle: 'term', body: `private ${id}` });
  r.pass = () => makeOrcaMailBridge(r.options).pass(r.args);
  r.read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
  r.seed = rows => fs.writeFileSync(r.retry, JSON.stringify({ version: 1, seat: 'seat', agent: 'agent', notice_after: null, rows }));
  r.accepted = (id, sequence, more = {}) => ({ source_id: id, sequence, body: `accepted ${id}`, request_id: `orca:${id}`, attempts: 0, cooldown_until: 0, stored_id: null, notice_stored_id: null, last_reason: null, ...more });
  return r;
}

test('recipient change holds old custody, alerts independently once across restart and exposes reconcile state', async t => {
  const r = rig(t); r.source = [r.row('a', 1)];
  await r.pass();
  const prior = fs.readFileSync(r.retry, 'utf8');
  r.args.agent = 'new-agent';
  r.args.tokenFile = undefined; // the out-of-band path must not depend on a Mupot credential
  r.source = [r.row('b', 2)];
  const out = await r.pass();
  assert.equal(r.alerts.length, 1, 'retarget needs an operator signal outside Mupot');
  assert.equal(out.held, 'recipient_changed');
  assert.equal(out.backlog, 2, 'retained and newly held rows stay visible');
  assert.equal(r.read(r.hold).previous_agent, 'agent');
  assert.equal(r.read(r.hold).rows[0].source_id, 'b');
  assert.equal(fs.readFileSync(r.retry, 'utf8'), prior, 'never retarget accepted custody');
  assert.equal(r.sent.length, 1, 'binding failure must prevent sends to new recipient');
  await r.pass();
  assert.equal(r.alerts.length, 1, 'durable claim prevents repeat human warnings');
  assert.equal(r.sent.length, 1);
});

test('all-Mupot failure still alerts through independent channel once per row', async t => {
  const r = rig(t); r.source = [r.row('a', 1)];
  for (let i = 0; i < 4; i++) await r.pass();
  assert.equal(r.alerts.length, 1);
  assert.match(r.alerts[0].key, /^orca-mail-failure:/);
  assert.ok(!r.alerts[0].body.includes('private a'), 'no untrusted message body in human notification');
  await r.pass(); await r.pass();
  assert.equal(r.alerts.length, 1);
  assert.equal(fs.existsSync(r.cursorFile), false);
});

test('failed operator notice is claimed before invocation and never floods or proves delivery', async t => {
  const r = rig(t); r.source = [r.row('a', 1)];
  let calls = 0, claimSeen = false;
  r.options.notifyOperator = async () => {
    calls++;
    claimSeen = fs.existsSync(r.alertFile) && Object.values(r.read(r.alertFile).events).some(e => e.status === 'attempting');
    throw new Error('sensitive failure text must not escape');
  };
  for (let i = 0; i < 7; i++) await r.pass();
  assert.equal(calls, 1);
  assert.equal(claimSeen, true, 'one-shot claim must be durable before notifier invocation');
  assert.equal(Object.values(r.read(r.alertFile).events)[0].status, 'failed');
  assert.equal(fs.existsSync(r.cursorFile), false);
});

test('lower unproven source rows stay in the durable queue without cursor rewind', async t => {
  const r = rig(t); fs.writeFileSync(r.cursorFile, JSON.stringify({ seat: 50 }));
  r.source = [r.row('new1', 1), r.row('new2', 2)];
  const out = await r.pass();
  assert.equal(out.held, undefined); assert.equal(out.backlog, 2);
  assert.equal(r.read(r.cursorFile).seat, 50);
  assert.deepEqual(r.read(r.retry).rows.map(x => x.source_id), ['new1', 'new2']);
  assert.equal(r.alerts.length, 0); assert.equal(r.sent.length, 2);
  r.source = []; await r.pass();
  assert.equal(r.read(r.retry).rows.length, 2, 'window disappearance cannot erase failed lower rows');
  assert.equal(r.alerts.length, 0); assert.equal(fs.existsSync(r.hold), false);
});

test('lower-row recovery permits newer mail and a proven frontier without a history hold', async t => {
  const r = rig(t); fs.writeFileSync(r.cursorFile, JSON.stringify({ seat: 50 }));
  r.source = [r.row('new1', 1)]; await r.pass();
  r.source = [r.row('new2', 2)]; await r.pass();
  assert.deepEqual(r.read(r.retry).rows.map(x => x.source_id), ['new1', 'new2']);
  r.fail = false; r.source = [r.row('crossed-old-cursor', 51)];
  const out = await r.pass();
  assert.equal(out.sent, 3); assert.equal(out.held, undefined);
  assert.equal(r.read(r.cursorFile).seat, 51); assert.equal(r.read(r.retry).rows.length, 0);
  assert.equal(fs.existsSync(r.hold), false); assert.equal(r.alerts.length, 0);
});

test('empty source windows do not fabricate a reset', async t => {
  const r = rig(t); fs.writeFileSync(r.cursorFile, JSON.stringify({ seat: 50 }));
  await r.pass();
  assert.equal(r.alerts.length, 0);
  assert.equal(fs.existsSync(r.hold), false);
});

test('observe mode creates neither holds nor human notifications', async t => {
  const r = rig(t); fs.writeFileSync(r.cursorFile, JSON.stringify({ seat: 50 }));
  r.source = [r.row('new', 1)]; r.args.live = false;
  const out = await r.pass();
  assert.equal(out.held, undefined);
  assert.equal(out.seen, 1);
  assert.equal(fs.existsSync(r.hold), false);
  assert.equal(fs.existsSync(r.alertFile), false);
  assert.equal(r.alerts.length, 0);
});

test('C3 cooldown lasts exactly five minutes and not one millisecond', async t => {
  const r = rig(t); r.source = [r.row('a', 1)];
  for (let i = 0; i < 3; i++) await r.pass();
  r.clock = 299999; await r.pass();
  assert.equal(r.sent.filter(x => x.request_id === 'orca:a').length, 3);
  r.clock = 300000; await r.pass();
  assert.equal(r.sent.filter(x => x.request_id === 'orca:a').length, 4);
});

test('C4 a cooled poison row cannot consume the one-send budget for a fresh row', async t => {
  const r = rig(t); r.options.maxPerPass = 1; r.source = [r.row('a', 1)];
  for (let i = 0; i < 3; i++) await r.pass();
  r.source.push(r.row('b', 2)); r.fail = false;
  const out = await r.pass();
  assert.equal(out.sent, 1);
  assert.equal(r.sent.filter(x => x.request_id === 'orca:b').length, 1);
  assert.equal(fs.existsSync(r.cursorFile), false);
});

test('W2 a persisted confirmed row still owes its late failure warning', async t => {
  const r = rig(t); r.fail = false;
  fs.writeFileSync(r.cursorFile, JSON.stringify({ seat: 1 }));
  r.seed([r.accepted('a', 1, { attempts: 3, stored_id: 'delivered' })]);
  await r.pass();
  assert.equal(r.alerts.length, 1);
  assert.equal(r.sent.filter(x => x.request_id.startsWith('orca-mail-failure:')).length, 1);
  assert.equal(r.read(r.retry).rows.length, 0);
});

test('W4 warning request id and body stay identical across rejected retries and restart', async t => {
  const r = rig(t); r.seed([r.accepted('a', 1, { attempts: 3, cooldown_until: 300000 })]);
  await r.pass(); await r.pass();
  const notices = r.sent.filter(x => x.request_id.startsWith('orca-mail-failure:'));
  assert.equal(notices.length, 2);
  assert.equal(notices[0].request_id, notices[1].request_id);
  assert.equal(notices[0].body, notices[1].body);
});

test('B6 durable rows are sorted before any delivery or confirmed-prefix advancement', async t => {
  const r = rig(t);
  r.seed([r.accepted('b', 2, { stored_id: 'already-b' }), r.accepted('a', 1)]);
  await r.pass();
  assert.equal(fs.existsSync(r.cursorFile), false, 'stored B cannot leap over unconfirmed A');
  assert.deepEqual(r.read(r.retry).rows.map(x => x.source_id), ['a', 'b']);
});

test('a clock jump cannot preserve an implausibly long poison-row cooldown', async t => {
  const r = rig(t); r.seed([r.accepted('a', 1, { attempts: 3, cooldown_until: 3e12 })]);
  await r.pass();
  assert.equal(r.read(r.retry).rows[0].cooldown_until, 300000);
  r.clock = 300000; await r.pass();
  assert.equal(r.sent.filter(x => x.request_id === 'orca:a').length, 1);
});

test('an uncertain one-shot human notification is not repeated after restart', async t => {
  const r = rig(t); r.seed([r.accepted('a', 1, { attempts: 3, cooldown_until: 300000 })]);
  await r.pass();
  const ledger = r.read(r.alertFile);
  Object.values(ledger.events)[0].status = 'attempting';
  fs.writeFileSync(r.alertFile, JSON.stringify(ledger));
  await r.pass();
  assert.equal(r.alerts.length, 1);
  assert.equal(Object.values(r.read(r.alertFile).events)[0].status, 'attempting');
});


test('a foreign high sequence cannot hide a lower target row from the replay queue', async t => {
  const r = rig(t); fs.writeFileSync(r.cursorFile, JSON.stringify({ seat: 50 }));
  r.source = [{ ...r.row('foreign', 100), to_handle: 'other' }, r.row('new', 1)];
  const out = await r.pass();
  assert.equal(out.held, undefined);
  assert.deepEqual(r.read(r.retry).rows.map(x => x.source_id), ['new']);
  assert.equal(r.sent.length, 1); assert.equal(r.alerts.length, 0);
});

test('a new low sequence and high row for the same target both get stored', async t => {
  const r = rig(t); r.fail = false; r.source = [r.row('old', 1)]; await r.pass();
  r.source = [r.row('reset-new', 1), r.row('new-high', 2)];
  const out = await r.pass();
  assert.equal(out.held, undefined); assert.equal(out.sent, 2);
  assert.equal(r.read(r.cursorFile).seat, 2);
  assert.deepEqual(r.sent.map(x => x.request_id), ['orca:old', 'orca:reset-new', 'orca:new-high']);
});

test('previously observed low rows do not hold ordinary source progress', async t => {
  const r = rig(t); r.fail = false; r.source = [r.row('old', 1)];
  await r.pass();
  r.source = [r.row('old', 1), r.row('next', 2)];
  const out = await r.pass();
  assert.equal(out.held, undefined);
  assert.equal(r.read(r.cursorFile).seat, 2);
  assert.equal(r.alerts.length, 0);
});


test('forty failed rows produce at most one human warning per seat per hour', async t => {
  const r = rig(t); r.source = Array.from({ length: 40 }, (_, i) => r.row(`outage_${i}`, i+1));
  for (let i=0; i<100; i++) await r.pass();
  assert.equal(r.alerts.length, 1, 'row warnings must coalesce during a large outage');
  r.clock = 3599999; await r.pass();
  assert.equal(r.alerts.length, 1);
  r.clock = 3600000; await r.pass();
  assert.equal(r.alerts.length, 2, 'a later hourly digest may signal the continuing outage');
});

test('recipient restore preserves newly held snapshots with their own observed binding', async t => {
  const r=rig(t); r.source=[r.row('original', 1)]; await r.pass();
  r.args.agent='changed'; r.source=[r.row('changed-mail', 2)]; await r.pass();
  const prior=r.read(r.hold);
  r.args.agent='agent'; r.source=[r.row('restored-mail', 3)]; await r.pass();
  const current=r.read(r.hold);
  assert.equal(current.agent, prior.agent, 'M05 existing hold binding must never be relabeled');
  assert.deepEqual(current.rows.map(x=>[x.source_id,x.observed_agent]), [['changed-mail','changed'],['restored-mail','agent']]);
  assert.equal(r.sent.length, 1);
});

test('new hold instances at the same cursor have distinct warnings despite old tombstones', async t => {
  const r=rig(t); fs.writeFileSync(r.cursorFile, JSON.stringify({seat:50}));
  r.seed([]); r.args.agent='changed';
  r.source=[r.row('epoch-one',1)]; await r.pass();
  const first=r.read(r.hold).notice_key;
  fs.renameSync(r.hold, r.hold+'.archived'); // fixture models completed owner reconciliation
  r.source=[r.row('epoch-two',1)]; await r.pass();
  const second=r.read(r.hold).notice_key;
  assert.notEqual(first,second);
  assert.equal(r.alerts.length,2);
  await r.pass(); assert.equal(r.alerts.length,2, 'the same active incident stays one-shot');
});

for (const content of ['', 'not-json']) {
  test(`corrupt operator ledger does not gate normal mail (${content || 'empty'})`, async t => {
    const r=rig(t); r.fail=false;
    r.seed([r.accepted('a',1,{attempts:3})]);
    fs.writeFileSync(r.alertFile,content);
    await assert.doesNotReject(r.pass());
    assert.equal(r.read(r.cursorFile).seat,1);
    assert.equal(r.alerts.length,0,'unrecordable notification must not execute');
    assert.equal(fs.readFileSync(r.alertFile,'utf8'),content,'preserve corrupt evidence');
  });
}

test('empty source windows preserve stored receipts and ordinary progress', async t => {
  const r=rig(t); r.fail=false; r.source=[r.row('a',1),r.row('b',2)]; await r.pass();
  const census=r.read(r.retry).source_window;
  r.source=[]; await r.pass();
  assert.deepEqual(r.read(r.retry).source_window,census);
  r.source=[r.row('a',1),r.row('b',2),r.row('c',3)];
  const out=await r.pass(); assert.equal(out.held,undefined); assert.equal(r.read(r.cursorFile).seat,3);
});

test('M16b an unavailable source cannot replace stored receipts', async t => {
  const r=rig(t); r.fail=false; r.source=[r.row('a',1)]; await r.pass();
  const census=r.read(r.retry).source_window;
  r.options.orca={orchestrationInbox:async()=>{throw new Error('fixture source down');}};
  await assert.doesNotReject(r.pass());
  assert.deepEqual(r.read(r.retry).source_window,census);
});

test('M29 observe mode with a due failure warning never notifies or mutates state', async t => {
  const r=rig(t); r.seed([r.accepted('a',1,{attempts:3})]); r.args.live=false;
  const state=fs.readFileSync(r.retry,'utf8');
  await r.pass();
  assert.equal(r.alerts.length,0); assert.equal(r.sent.length,0);
  assert.equal(fs.readFileSync(r.retry,'utf8'),state); assert.equal(fs.existsSync(r.alertFile),false);
});

test('M06 held snapshots are durable before the operator callback observes the incident', async t => {
  const r=rig(t); fs.writeFileSync(r.cursorFile,JSON.stringify({seat:50}));
  r.seed([]); r.args.agent='changed';
  r.source=[r.row('snapshot',1)]; let seen=[];
  r.options.notifyOperator=async()=>{seen=fs.existsSync(r.hold)?r.read(r.hold).rows.map(x=>x.source_id):[];return {ok:true};};
  await r.pass(); assert.deepEqual(seen,['snapshot']);
});


test('a future row-warning timestamp cannot suppress operator signals for years', async t => {
  const r=rig(t); r.seed([r.accepted('a',1,{attempts:3,cooldown_until:300000})]);
  fs.writeFileSync(r.alertFile,JSON.stringify({version:1,seat:'seat',events:{},next_row_notice_at:3e12}));
  await r.pass();
  assert.equal(r.read(r.alertFile).next_row_notice_at,3600000);
  r.clock=3600000; await r.pass();
  assert.equal(r.alerts.length,1);
});


test('a known lower-only source view does not fabricate a reset hold', async t => {
  const r=rig(t);r.fail=false;r.source=[r.row('known8',8),r.row('known9',9)];await r.pass();
  r.source=[r.row('known8',8)];
  const out=await r.pass();
  assert.equal(out.held,undefined);
  assert.equal(r.read(r.cursorFile).seat,9);
});
