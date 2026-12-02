import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createSeatlink } from '../lib/service.mjs';
import { makeRegistry } from '../lib/registry.mjs';
import { makeOrca } from '../lib/orca.mjs';

const agent = '5eed0003-0000-4000-8000-000000000003';
const hostId = '5eed0001-0000-4000-8000-000000000001';
const keys = crypto.generateKeyPairSync('ed25519');
const fixtureSecret = 'FIXTURE-TOKEN-DO-NOT-PERSIST';

class Socket {
  static instances = [];
  constructor(url) {
    this.url = url;
    this.handlers = {};
    Socket.instances.push(this);
  }
  addEventListener(name, fn) { (this.handlers[name] ||= []).push(fn); }
  send() {}
  close() { this.emit('close', { code: 1000 }); }
  emit(name, event) { for (const fn of this.handlers[name] || []) fn(event); }
  frame(obj) { this.emit('message', { data: JSON.stringify(obj) }); }
}

function fixture(t, { transport, authMode, hasKey = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seatlink-oauth-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const keyFile = path.join(dir, 'host.jwk');
  if (hasKey) fs.writeFileSync(keyFile, JSON.stringify(keys.privateKey.export({ format: 'jwk' })), { mode: 0o600 });
  const outputs = [], calls = [], prompts = [];
  const stateFile = path.join(dir, 'state.json');
  const state = {
    getCursor: () => 0,
    setCursor: (id, seq) => fs.writeFileSync(stateFile, JSON.stringify({ [id]: seq })),
    receipt: (kind, fields) => outputs.push({ kind, ...fields }),
  };
  const orca = {
    listTerminals: async () => [],
    sendPrompt: async (handle, text) => { prompts.push({ handle, text }); return { accepted: true, stages: ['turn_started'] }; },
    isIdle: async () => true,
  };
  const registry = makeRegistry({ orca, file: path.join(dir, 'registry.json') });
  registry.set('example-coo', { fleet: 'f', worktreeId: 'background', tabId: 'tab', leafId: 'leaf', handle: 'term_background' });
  registry.set('other', { fleet: 'f', worktreeId: 'focused', tabId: 'tab2', leafId: 'leaf2', handle: 'term_focused' });
  const fleet = {
    name: 'f', host: 'mac', mode: 'live', host_agent_id: hostId, host_key_file: keyFile,
    seats: [{ seat: 'example-coo', mupot_agent_id: agent, mupot_token_file: '/must-not-read-harness-credentials' }],
    ...(transport ? { transport } : {}), ...(authMode ? { auth_mode: authMode } : {}),
  };
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    assert.equal(url, 'https://pot.example/api/fleet/events/ticket', 'no MCP, refresh, registration, or bearer endpoints');
    const b = JSON.parse(init.body);
    const canonical = Buffer.from(['seat-events-ticket:v1', 'mumega', hostId, agent, String(b.ts), b.nonce].join('\n'));
    assert.equal(crypto.verify(null, canonical, keys.publicKey, Buffer.from(b.sig, 'base64url')), true);
    assert.equal(init.headers.Authorization, undefined);
    return new Response(JSON.stringify({ ticket: 'fixture-channel-ticket', agents: [agent], refused: [] }), { headers: { 'Content-Type': 'application/json' } });
  };
  const svc = createSeatlink({ config: { mupot_api_url: 'https://pot.example', mupot_tenant: 'mumega', channel_keepalive_ms: 0, fleets: [fleet] }, orca, registry, state, host: 'mac', log: (s) => outputs.push(s), herdrRunning: () => false, fetchImpl, WebSocketImpl: Socket });
  t.after(() => svc.stop());
  return { svc, outputs, calls, prompts, dir, stateFile };
}

const socketAfterStart = async (fx) => {
  await fx.svc.start();
  for (let n = 0; n < 100; n++) {
    if (Socket.instances.length) return Socket.instances.at(-1);
    await new Promise((r) => setImmediate(r));
  }
  assert.fail('expected signed event channel');
};

test('OAuth harness mode is default: no bearer files, no plugin token exchange or refresh', async (t) => {
  Socket.instances = [];
  const fx = fixture(t);
  const ws = await socketAfterStart(fx);
  assert.equal(fx.svc.status()[0].auth_mode, 'oauth-harness');
  assert.equal(fx.svc.status()[0].weld, 'grant');
  assert.equal(fx.calls.length, 1);
  assert.match(ws.url, /^wss:\/\/pot\.example\/api\/fleet\/events\?ticket=/);
});

test('mail hint wakes only the mapped background Orca seat and persists no OAuth secrets', async (t) => {
  Socket.instances = [];
  const fx = fixture(t);
  const ws = await socketAfterStart(fx);
  ws.emit('open', {});
  ws.frame({ type: 'ready', subscriptions: [{ agent, ok: true }] });
  fx.svc.onAgentStatus({ worktreeId: 'background', paneKey: 'tab:leaf', state: 'working' });
  ws.frame({ type: 'hint', agent, hint: { id: 'mail-1', seq: 1, from_agent: 'alpha', body: fixtureSecret, access_token: fixtureSecret, refresh_token: fixtureSecret } });
  await fx.svc.seats.get('example-coo').chain;
  assert.equal(fx.prompts.length, 0);
  fx.svc.onAgentStatus({ worktreeId: 'wrong', paneKey: 'tab:leaf', state: 'done' });
  await fx.svc.seats.get('example-coo').chain;
  assert.equal(fx.prompts.length, 0);
  fx.svc.onAgentStatus({ worktreeId: 'background', paneKey: 'tab:leaf', state: 'done' });
  await fx.svc.seats.get('example-coo').chain;
  assert.equal(fx.prompts.length, 1);
  assert.equal(fx.prompts[0].handle, 'term_background');
  assert.match(fx.prompts[0].text, /Mail for seat example-coo/);
  assert.equal(JSON.parse(fs.readFileSync(fx.stateFile))[agent], 1);
  const publicOutput = JSON.stringify([fx.outputs, fx.prompts, fx.svc.status(), fs.readFileSync(fx.stateFile, 'utf8'), fs.readFileSync(path.join(fx.dir, 'registry.json'), 'utf8')]);
  assert.equal(publicOutput.includes(fixtureSecret), false);
  assert.equal(publicOutput.includes('fixture-channel-ticket'), false);
});

test('OAuth harness refuses SSE and unknown auth modes rather than using a bearer', async (t) => {
  for (const options of [{ transport: 'sse' }, { authMode: 'typo' }]) {
    const fx = fixture(t, options);
    await fx.svc.start();
    assert.equal(fx.calls.length, 0);
    assert.equal(fx.prompts.length, 0);
    assert.match(fx.svc.status()[0].transport, /^refused:/);
  }
});

test('missing host enrollment fails closed without falling back to harness tokens', async (t) => {
  const fx = fixture(t, { hasKey: false });
  await fx.svc.start();
  assert.equal(fx.calls.length, 0);
  assert.equal(fx.svc.status()[0].transport, 'refused:host_identity_missing');
});

test('the wake adapter uses Orca terminal send with Enter and a submission receipt', async () => {
  const calls = [];
  const orca = makeOrca({ cli: 'orca-fixture', exec: (cli, args, options, cb) => { calls.push({ cli, args }); cb(null, JSON.stringify({ ok: true, result: { accepted: true, stages: ['turn_started'] } })); } });
  const r = await orca.sendPrompt('term_background', '[mupot] Mail');
  assert.equal(r.accepted, true);
  assert.deepEqual(calls[0].args, ['terminal', 'send', '--terminal', 'term_background', '--text', '[mupot] Mail', '--enter', '--wait-submit', '15', '--json']);
});

test('connection errors cannot leak a short-lived channel ticket through exception text', async (t) => {
  const fx = fixture(t);
  // Exercise the real channel implementation independently with an exception containing its URL.
  const { openFleetChannel } = await import('../lib/channel.mjs');
  const ac = new AbortController();
  await openFleetChannel({
    api: 'https://pot.example', identity: { tenant: 'mumega', hostAgentId: hostId, key: keys.privateKey },
    seats: [{ agent, spec: { seat: 'example-coo' }, since: () => 0 }],
    onHints: () => {}, onState: () => {}, log: (s) => fx.outputs.push(s), signal: ac.signal,
    fetchImpl: async () => new Response(JSON.stringify({ ticket: fixtureSecret, agents: [agent], refused: [] }), { headers: { 'Content-Type': 'application/json' } }),
    WebSocketImpl: class { constructor(url) { throw new Error(`Connection failed: ${url}`); } },
    sleep: async () => ac.abort(), keepaliveMs: 0,
  });
  assert.equal(JSON.stringify(fx.outputs).includes(fixtureSecret), false);
});

test('server diagnostic text never propagates credentials into status or logs', async (t) => {
  Socket.instances = [];
  const fx = fixture(t);
  const ws = await socketAfterStart(fx);
  ws.emit('open', {});
  ws.frame({ type: 'ready', subscriptions: [{ agent, ok: true }] });
  ws.frame({ type: 'error', reason: fixtureSecret });
  ws.frame({ type: fixtureSecret, agent: fixtureSecret });
  ws.frame({ type: 'revoked', agent, reason: fixtureSecret });
  assert.equal(JSON.stringify([fx.outputs, fx.svc.status()]).includes(fixtureSecret), false);
});

test('host signing keys reject group/world access and non-regular files', async (t) => {
  const { loadHostKey } = await import('../lib/channel.mjs');
  const fx = fixture(t);
  const keyFile = path.join(fx.dir, 'host.jwk');
  assert.ok(loadHostKey(keyFile));
  fs.chmodSync(keyFile, 0o644);
  assert.equal(loadHostKey(keyFile), null);
  fs.chmodSync(keyFile, 0o600);
  const link = path.join(fx.dir, 'key-link');
  fs.symlinkSync(keyFile, link);
  assert.equal(loadHostKey(link), null);
});
