import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeOrcaMailBridge, retryFileForSeat } from '../lib/orcamail.mjs';

const HOUR = 60 * 60 * 1000;
function rig(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-15-16-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const tokenFile = path.join(dir, 'fixture'); fs.writeFileSync(tokenFile, 'fixture', { mode: 0o600 });
  const r = { source: [], records: new Map(), calls: [], alerts: [], failed: new Set(), clock: 1000, notifyOk: true, cursorFile: path.join(dir, 'cursor.json') };
  r.args = { seat: 'seat', handle: 'term', agent: 'agent', tokenFile, live: true };
  r.row = (id, sequence) => ({ id, sequence, to_handle: 'term', body: `private ${id}` });
  r.retry = retryFileForSeat(r.cursorFile, 'seat');
  r.options = {
    cursorFile: r.cursorFile, gapFile: path.join(dir, 'gap.json'), api: 'https://fixture.invalid',
    orca: { orchestrationInbox: async () => r.source }, now: () => r.clock,
    notifyOperator: async event => { r.alerts.push(event); return { ok: r.notifyOk }; },
    fetchImpl: async (_url, init) => {
      const a = JSON.parse(init.body).params.arguments; r.calls.push(a);
      if (r.failed.has(a.request_id) || r.failed.has('*') || (r.failNotices && a.request_id.startsWith('orca-mail-failure:'))) return new Response('fixture outage', { status: 404 });
      const old = r.records.get(a.request_id);
      if (old && old !== a.body) return new Response(JSON.stringify({ result: { isError: true, structuredContent: { error: 'request_id_conflict' } } }));
      r.records.set(a.request_id, a.body);
      return new Response(JSON.stringify({ result: { structuredContent: { id: `stored-${a.request_id}`, duplicate: !!old } } }));
    },
  };
  r.pass = () => makeOrcaMailBridge(r.options).pass(r.args);
  r.read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
  return r;
}

test('issue15: a permanent request_id_conflict row is held once and the cursor passes it', async t => {
  const r = rig(t);
  r.source = [];
  for (let n = 50; n <= 80; n++) r.source.push(r.row(`msg_${n}`, n));
  r.records.set('orca:msg_50', 'older body format'); // mupot already stored msg_50 in another format
  for (let i = 0; i < 6; i++) await r.pass();
  assert.equal(r.read(r.cursorFile).seat, 80, 'cursor must not freeze at the conflict row');
  assert.equal(r.records.has('orca:msg_80'), true, 'later mail delivers');
  assert.equal(r.calls.filter(c => c.request_id === 'orca:msg_50').length, 1, 'conflict is terminal: never resent');
  const conflictAlerts = r.alerts.filter(a => a.key.startsWith('orca-mail-conflict:'));
  assert.equal(conflictAlerts.length, 1, 'exactly one alert for the held row');
  assert.equal(r.alerts.filter(a => a.key.startsWith('orca-mail-failure:')).length, 0, 'no failure-notice storm');
  assert.equal(r.calls.filter(c => c.request_id.startsWith('orca-mail-failure:')).length, 0);
  const rows = r.read(r.retry).rows;
  assert.deepEqual(rows.map(x => x.source_id), ['msg_50'], 'only the held row is retained for the operator');
  assert.equal(rows[0].terminal, 'request_id_conflict');
  assert.equal(rows[0].stored_id, null, 'a conflict is never recorded as a stored receipt');
  assert.equal((await r.pass()).backlog, 0);
});

test('issue15: a conflict in the middle of a window does not stall rows after it, restart-safe', async t => {
  const r = rig(t);
  r.source = [r.row('a', 1), r.row('b', 2), r.row('c', 3)];
  r.records.set('orca:b', 'other');
  await r.pass();
  assert.equal(r.read(r.cursorFile).seat, 3);
  r.source = [...r.source, r.row('d', 4)];
  await r.pass();
  assert.equal(r.read(r.cursorFile).seat, 4);
  assert.equal(r.calls.filter(c => c.request_id === 'orca:b').length, 1);
});

test('issue16: a failing hold alert is capped per hour and in total', async t => {
  const r = rig(t);
  r.source = [r.row('original', 1)]; r.failed.add('orca:original'); await r.pass();
  r.args.agent = 'replacement'; r.notifyOk = false;
  for (let i = 0; i < 100; i++) { await r.pass(); r.clock += 30 * 1000; } // 50 minutes of ticks
  assert.equal(r.alerts.length, 1, 'no retry inside the one-hour window');
  for (let i = 0; i < 40; i++) { r.clock += HOUR + 1; await r.pass(); await r.pass(); }
  assert.equal(r.alerts.length, 5, 'total attempts are capped');
  assert.equal(r.alerts.every(a => a.key === r.alerts[0].key), true);
  assert.equal(Object.values(r.read(`${r.retry}.operator.json`).events)[0].status, 'failed');
});

test('issue16: an hourly hold-alert retry that finally delivers stops', async t => {
  const r = rig(t);
  r.source = [r.row('original', 1)]; r.failed.add('orca:original'); await r.pass();
  r.args.agent = 'replacement'; r.notifyOk = false;
  await r.pass(); r.notifyOk = true;
  await r.pass(); assert.equal(r.alerts.length, 1, 'too early');
  r.clock += HOUR + 1; await r.pass(); assert.equal(r.alerts.length, 2);
  r.clock += 5 * HOUR; await r.pass(); assert.equal(r.alerts.length, 2, 'delivered stays once');
});

test('issue16: failed ROW warnings are never retried, even after the interval', async t => {
  const r = rig(t);
  r.source = [r.row('a', 1)]; r.failed.add('*'); r.notifyOk = false;
  for (let i = 0; i < 30; i++) { r.clock += 2 * HOUR; await r.pass(); }
  const row = r.alerts.filter(a => a.key.startsWith('orca-mail-failure:'));
  assert.equal(row.length, 1, 'one attempt, then reconcile manually');
});

test('issue15: a row that failed 3 times and then conflicts sends no failure notice and passes the cursor', async t => {
  const r = rig(t);
  r.source = [r.row('a', 1), r.row('b', 2)]; r.failed.add('orca:a');
  for (let i = 0; i < 3; i++) { await r.pass(); r.clock += 10 * 60 * 1000; }
  assert.equal(r.read(r.retry).rows.find(x => x.source_id === 'a').attempts, 3);
  r.failed.clear(); r.failNotices = true; r.records.set('orca:a', 'older format');
  r.clock += HOUR; await r.pass(); await r.pass();
  assert.equal(r.read(r.cursorFile).seat, 2);
  const noticesAfterConflict = r.calls.filter(c => c.request_id.startsWith('orca-mail-failure:')).length;
  r.clock += HOUR; await r.pass();
  assert.equal(r.calls.filter(c => c.request_id.startsWith('orca-mail-failure:')).length, noticesAfterConflict, 'terminal rows never get more failure notices');
});
