import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeOrcaMailBridge } from '../lib/orcamail.mjs';
import { makeOrca } from '../lib/orca.mjs';

test('the CLI wrapper requests its supported100-row default', async () => {
  const calls = [];
  const orca = makeOrca({ cli: 'fixture-cli', exec: (_cli, args, _opts, cb) => {
    calls.push(args);
    cb(null, JSON.stringify({ ok: true, result: { messages: [] } }));
  } });
  await orca.orchestrationInbox('term_test');
  assert.equal(calls[0][calls[0].indexOf('--limit') + 1], '100');
});

function history(t, count, cursor = 0, noticeFailures = 0) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-history-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const tokenFile = path.join(dir, 'fixture-value'), cursorFile = path.join(dir, 'cursor.json'), gapFile = path.join(dir, 'gaps.json');
  fs.writeFileSync(tokenFile, 'offline-test-value', { mode: 0o600 });
  fs.writeFileSync(cursorFile, JSON.stringify({ test: cursor }));
  const records = new Map(), calls = [], logs = [];
  const messages = Array.from({ length: count }, (_, i) => ({ id: `msg_${i+1}`, sequence: i+1, to_handle: 'term_test', body: 'untrusted data' })).reverse();
  const options = {
    orca: { orchestrationInbox: async (_handle, limit) => { calls.push(limit); return messages.slice(0, Math.min(limit, 100)); } },
    api: 'https://fixture.invalid', cursorFile, gapFile, log: value => logs.push(value),
    fetchImpl: async (_url, init) => {
      const args = JSON.parse(init.body).params.arguments;
      if (!args.request_id.startsWith('orca:msg_') && noticeFailures-- > 0) return new Response('temporarily unavailable', { status: 503 });
      const prior = records.get(args.request_id);
      if (prior && prior.body !== args.body) return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { isError: true, structuredContent: { error: 'request_id_conflict', status: 409 } } }), { status: 200 });
      records.set(args.request_id, args);
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { structuredContent: { id: args.request_id, seq: records.size, to: args.to, duplicate: !!prior } } }), { status: 200 });
    },
  };
  return { bridge: makeOrcaMailBridge(options), newBridge: () => makeOrcaMailBridge(options), records, calls, logs, gapFile, cursorFile,
    imports: () => [...records].filter(([id]) => id.startsWith('orca:msg_')), notices: () => [...records].filter(([id]) => !id.startsWith('orca:msg_')),
    args: { seat: 'test', handle: 'term_test', agent: 'agent-test', tokenFile, live: true } };
}

test('saturated100 window imports the available suffix with one visible warning and no completeness claim', async t => {
  const r = history(t, 501), out = await r.bridge.pass(r.args);
  assert.equal(out.history_gap_possible, true);
  assert.equal(out.history_complete, false);
  assert.equal(r.imports().length, 10);
  assert.ok(!r.records.has('orca:msg_1'), 'older history is explicitly deferred, not called recovered');
  assert.equal(r.notices().length, 1);
  assert.match(r.notices()[0][1].body, /older messages/);
  assert.match(r.notices()[0][1].body, /not complete/i);
  assert.ok(r.logs.some(line => /gap|truncated/i.test(line)));
  assert.deepEqual(r.calls, [100]);
  assert.equal(JSON.parse(fs.readFileSync(r.gapFile, 'utf8')).test.reason, 'history_window_saturated');
});

test('a saturated legacy window replays unproven history and catches up without a manual ACK', async t => {
  const r = history(t, 100, 50);
  for (let i = 0; i < 10; i++) assert.equal((await r.bridge.pass(r.args)).held, undefined);
  assert.equal(r.imports().length, 100, 'bare cursor is not a named storage receipt for old IDs');
  assert.equal(r.notices().length, 1);
  assert.equal(JSON.parse(fs.readFileSync(r.cursorFile, 'utf8')).test, 100);
});

test('a99-row snapshot imports oldest first without a saturation warning', async t => {
  const r = history(t, 99);
  for (let i = 0; i < 10; i++) await r.bridge.pass(r.args);
  assert.equal(r.imports().length, 99);
  assert.equal(r.notices().length, 0);
  assert.equal(r.imports()[0][0], 'orca:msg_1');
});

test('warning replay after restart and lost diagnostic state produces no duplicate or changed-body conflict', async t => {
  const r = history(t, 101);
  await r.bridge.pass(r.args);
  fs.rmSync(r.gapFile);
  const out = await r.newBridge().pass(r.args);
  assert.equal(out.history_notice_stored, true);
  assert.equal(r.notices().length, 1);
});

test('a failed warning retries on the next pass', async t => {
  const r = history(t, 101, 0, 1);
  assert.equal((await r.bridge.pass(r.args)).history_notice_stored, false);
  assert.equal((await r.bridge.pass(r.args)).history_notice_stored, true);
  assert.equal(r.notices().length, 1);
});

test('a saturated observe-only seat sends no notice or mail', async t => {
  const r = history(t, 101);
  await r.bridge.pass({ ...r.args, live: false });
  assert.equal(r.records.size, 0);
  assert.equal(JSON.parse(fs.readFileSync(r.cursorFile, 'utf8')).test, 0);
});

test('every saturated source pass logs its gap while the canonical notice remains once', async t => {
  const r = history(t, 100);
  await r.bridge.pass(r.args); await r.bridge.pass(r.args); await r.bridge.pass(r.args);
  assert.equal(r.logs.length, 3);
  for (const line of r.logs) assert.match(line, /gap|truncated/i);
  assert.equal(r.notices().length, 1);
});
