import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { callMupotTool, sendMupotMessage } from '../lib/mupotcall.mjs';

function input(t, result) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mupot-errors-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const tokenFile = path.join(dir, 'fixture-value');
  fs.writeFileSync(tokenFile, 'private_fixture_value', { mode: 0o600 });
  return { api: 'https://fixture.invalid', tokenFile, to: 'agent-test', body: 'data', requestId: 'orca:msg_test',
    fetchImpl: async () => new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result }), { status: 200 }) };
}

test('plain-text isError is a bounded tool_error, not an undefined pseudo-code', async t => {
  const args = input(t, { isError: true, content: [{ type: 'text', text: 'private_fixture_value' }] });
  const r = await callMupotTool({ ...args, name: 'send', args: {} });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'tool_error');
  assert.equal(JSON.stringify(r).includes('private_fixture_value'), false);
});

test('an explicit okfalse cannot become proof just because it contains an id', async t => {
  const r = await sendMupotMessage(input(t, { structuredContent: { ok: false, id: 'not-stored', status: 404 } }));
  assert.equal(r.ok, false);
});

test('refusals retain only safe status metadata and never the credential-bearing server body', async t => {
  const r = await callMupotTool({ ...input(t, { isError: true, structuredContent: { ok: false, error: 'private_fixture_value', status: 404, detail: 'private_fixture_value' } }), name: 'send', args: {} });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'tool_error');
  assert.deepEqual(r.data, { status: 404 });
  assert.equal(JSON.stringify(r).includes('private_fixture_value'), false);
});

test('an unnamed duplicate is not a stored receipt', async t => {
  const r = await sendMupotMessage(input(t, { structuredContent: { duplicate: true } }));
  assert.equal(r.ok, false);
});
