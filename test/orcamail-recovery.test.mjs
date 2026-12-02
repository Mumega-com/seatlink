import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeOrcaMailBridge } from '../lib/orcamail.mjs';

function fixture(t, firstFailure) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-recovery-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const tokenFile = path.join(dir, 'fixture-value');
  const cursorFile = path.join(dir, 'cursor.json');
  fs.writeFileSync(tokenFile, 'offline-test-value', { mode: 0o600 });
  const source = { id: 'msg_recovery', sequence: 41, to_handle: 'term_test', from_handle: 'term_source', subject: 'data', body: 'untrusted source data' };
  const records = new Map();
  let first = true;
  const fetchImpl = async (_url, init) => {
    if (first) { first = false; return firstFailure(); }
    const args = JSON.parse(init.body).params.arguments;
    records.set(args.request_id, args);
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { structuredContent: { id: 'stored-row', seq: 1, to: args.to, duplicate: false } } }), { status: 200 });
  };
  const bridge = makeOrcaMailBridge({ orca: { orchestrationInbox: async () => [source] }, api: 'https://fixture.invalid', fetchImpl, cursorFile });
  return { bridge, records, cursorFile, args: { seat: 'test', handle: 'term_test', agent: 'agent-test', tokenFile, live: true } };
}

for (const status of [401, 403, 408, 425, 429, 503]) {
  test(`HTTP${status} preserves the unsent source frontier and retries after recovery`, async t => {
    const r = fixture(t, () => new Response('failure', { status }));
    assert.equal((await r.bridge.pass(r.args)).failed, 1);
    const cursors = fs.existsSync(r.cursorFile) ? JSON.parse(fs.readFileSync(r.cursorFile, 'utf8')) : {};
    assert.equal(cursors.test ?? 0, 0, 'a connection failure is not delivery');
    await r.bridge.pass(r.args);
    assert.equal(r.records.size, 1);
    assert.equal(JSON.parse(fs.readFileSync(r.cursorFile, 'utf8')).test, 41);
  });
}
for (const [error, status] of [['forbidden', 403], ['db_error', 500]]) {
  test(`MCP${status} ${error} preserves the frontier even when HTTP is200`, async t => {
    const r = fixture(t, () => new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { isError: true, structuredContent: { ok: false, error, status } } }), { status: 200 }));
    assert.equal((await r.bridge.pass(r.args)).failed, 1);
    const cursors = fs.existsSync(r.cursorFile) ? JSON.parse(fs.readFileSync(r.cursorFile, 'utf8')) : {};
    assert.equal(cursors.test ?? 0, 0);
    await r.bridge.pass(r.args);
    assert.equal(r.records.size, 1);
  });
}
