import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { makeOrcaMailBridge, retryFileForSeat } from "../lib/orcamail.mjs";

function rig(t, reply) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "orca-failure-policy-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const tokenFile = path.join(dir, "token");
  const cursorFile = path.join(dir, "cursor.json");
  fs.writeFileSync(tokenFile, "fixture", { mode: 0o600 });
  const source = { id: "msg_a", sequence: 1, to_handle: "term", body: "data" };
  let calls = 0;
  const fetchImpl = async () => {
    calls++;
    return reply(calls);
  };
  return {
    cursorFile, calls: () => calls,
    bridge: makeOrcaMailBridge({ orca: { orchestrationInbox: async () => [source] }, api: "https://fixture.invalid", fetchImpl, cursorFile }),
    args: { seat: "seat", handle: "term", agent: "agent", tokenFile, live: true },
  };
}

const stored = () => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { structuredContent: { id: "stored-id", to: "agent" } } }), { status: 200 });
const mcpFailure = (error, status = 404) => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { isError: true, structuredContent: { ok: false, error, status } } }), { status: 200 });

for (const [name, failed] of [
  ["HTTP302", () => new Response("redirected", { status: 302 })],
  ["HTTP404", () => new Response("not found", { status: 404 })],
  ["HTTP400", () => new Response("bad request", { status: 400 })],
  ["plain-text isError", () => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { isError: true, content: [{ type: "text", text: "recipient_not_found" }] } }), { status: 200 })],
  ["recipient_not_found", () => mcpFailure("recipient_not_found")],
  ["send_target_not_visible", () => mcpFailure("send_target_not_visible")],
]) {
  test(`${name} holds cursor until a stored id is proven`, async t => {
    const r = rig(t, n => n === 1 ? failed() : stored());
    assert.equal((await r.bridge.pass(r.args)).failed, 1);
    assert.equal(fs.existsSync(r.cursorFile) ? JSON.parse(fs.readFileSync(r.cursorFile, "utf8")).seat ?? 0 : 0, 0);
    await r.bridge.pass(r.args);
    assert.equal(JSON.parse(fs.readFileSync(r.cursorFile, "utf8")).seat, 1);
  });
}

test("three failures quarantine a poison row, notify once, deliver later mail, and recover the held cursor", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "orca-quarantine-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const tokenFile = path.join(dir, "token"), cursorFile = path.join(dir, "cursor.json");
  fs.writeFileSync(tokenFile, "fixture", { mode: 0o600 });
  const messages = [
    { id: "msg_a", sequence: 1, to_handle: "term", body: "a" },
    { id: "msg_b", sequence: 2, to_handle: "term", body: "b" },
  ];
  let clock = 1000, aFailures = 0, notices = 0, bStores = 0;
  const fetchImpl = async (_url, init) => {
    const a = JSON.parse(init.body).params.arguments;
    if (a.request_id === "orca:msg_a" && aFailures++ < 3) return new Response("unavailable", { status: 404 });
    if (a.request_id.startsWith("orca-mail-failure:")) { notices++; return stored(); }
    if (a.request_id === "orca:msg_b") bStores++;
    return stored();
  };
  const bridge = makeOrcaMailBridge({ orca: { orchestrationInbox: async () => messages }, api: "https://fixture.invalid", fetchImpl, cursorFile, now: () => clock });
  const args = { seat: "seat", handle: "term", agent: "agent", tokenFile, live: true };
  await bridge.pass(args); await bridge.pass(args); await bridge.pass(args);
  await bridge.pass(args); // pending warning is retried independently while A is cooled
  assert.equal(bStores, 1, "later source mail proceeds while A is retained");
  assert.equal(notices, 1, "the retained warning has one stable stored record");
  assert.equal(fs.existsSync(cursorFile) ? JSON.parse(fs.readFileSync(cursorFile, "utf8")).seat ?? 0 : 0, 0, "B cannot cover A's hole");
  await bridge.pass(args);
  assert.equal(aFailures, 3, "cooldown prevents an immediate fourth attempt");
  clock += 300000;
  await bridge.pass(args);
  assert.equal(JSON.parse(fs.readFileSync(cursorFile, "utf8")).seat, 2, "the contiguous recovered prefix advances both receipts");
});

test("corrupt durable retry state fails closed without sending or moving the cursor", async t => {
  const r = rig(t, () => stored());
  fs.writeFileSync(retryFileForSeat(r.cursorFile, "seat"), "not-json", { mode: 0o600 });
  const out = await r.bridge.pass(r.args);
  assert.equal(out.failed, 1);
  assert.equal(r.calls(), 0);
  assert.equal(fs.existsSync(r.cursorFile), false);
});

test("one bridge isolates durable retry state for two seats", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "orca-two-seat-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cursorFile = path.join(dir, "cursor.json"), tokenFile = path.join(dir, "token");
  fs.writeFileSync(tokenFile, "fixture", { mode: 0o600 });
  let failures = 1;
  const bridge = makeOrcaMailBridge({
    orca: { orchestrationInbox: async handle => [{ id: `msg_${handle}`, sequence: 1, to_handle: handle, body: "data" }] },
    api: "https://fixture.invalid", cursorFile,
    fetchImpl: async () => failures-- > 0 ? new Response("no", { status: 404 }) : stored(),
  });
  const common = { agent: "agent", tokenFile, live: true };
  await bridge.pass({ ...common, seat: "a", handle: "a" });
  await bridge.pass({ ...common, seat: "b", handle: "b" });
  assert.ok(fs.existsSync(cursorFile), "seat B must progress independently of seat A retry state");
  assert.equal(JSON.parse(fs.readFileSync(cursorFile, "utf8")).b, 1);
  assert.ok(fs.existsSync(retryFileForSeat(cursorFile, "a")));
  assert.notEqual(retryFileForSeat(cursorFile, "a"), retryFileForSeat(cursorFile, "b"));
});

test("named duplicate proves delivery but an unnamed success never moves the cursor", async t => {
  const duplicate = rig(t, () => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { structuredContent: { id: "already-stored", duplicate: true } } }), { status: 200 }));
  await duplicate.bridge.pass(duplicate.args);
  assert.equal(JSON.parse(fs.readFileSync(duplicate.cursorFile, "utf8")).seat, 1);
  const unnamed = rig(t, () => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { structuredContent: { duplicate: true } } }), { status: 200 }));
  assert.equal((await unnamed.bridge.pass(unnamed.args)).failed, 1);
  assert.equal(fs.existsSync(unnamed.cursorFile), false);
});

test("thirty retained rows recover across bounded passes exactly once", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "orca-thirty-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const tokenFile = path.join(dir, "token"), cursorFile = path.join(dir, "cursor.json");
  fs.writeFileSync(tokenFile, "fixture", { mode: 0o600 });
  const records = new Map(); let outage = true, clock = 0;
  const bridge = makeOrcaMailBridge({
    orca: { orchestrationInbox: async () => Array.from({ length: 30 }, (_, i) => ({ id: `msg_${i + 1}`, sequence: i + 1, to_handle: "term", body: "data" })).reverse() },
    api: "https://fixture.invalid", cursorFile, now: () => clock,
    fetchImpl: async (_url, init) => {
      const a = JSON.parse(init.body).params.arguments;
      if (outage) return new Response("outage", { status: 404 });
      const prior = records.get(a.request_id); records.set(a.request_id, true);
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { structuredContent: { id: a.request_id, duplicate: !!prior } } }), { status: 200 });
    },
  });
  const args = { seat: "seat", handle: "term", agent: "agent", tokenFile, live: true };
  const first = await bridge.pass(args);
  assert.equal(first.backlog, 30, "every unconfirmed captured row remains in the reported backlog");
  await bridge.pass(args); await bridge.pass(args);
  outage = false; clock = 300000;
  for (let i = 0; i < 4; i++) await bridge.pass(args);
  assert.equal([...records].filter(([id]) => id.startsWith("orca:")).length, 30);
  assert.equal(JSON.parse(fs.readFileSync(cursorFile, "utf8")).seat, 30);
});

test("a failed warning remains due after the mail recovers and stores exactly once", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "orca-late-notice-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const tokenFile = path.join(dir, "token"), cursorFile = path.join(dir, "cursor.json");
  fs.writeFileSync(tokenFile, "fixture", { mode: 0o600 });
  let clock = 0, dataFailures = 3, noticeFailures = 2, notices = 0, dataStores = 0;
  const bridge = makeOrcaMailBridge({
    orca: { orchestrationInbox: async () => [{ id: "msg_a", sequence: 1, to_handle: "term", body: "data" }] },
    api: "https://fixture.invalid", cursorFile, now: () => clock,
    fetchImpl: async (_url, init) => {
      const a = JSON.parse(init.body).params.arguments;
      if (a.request_id.startsWith("orca-mail-failure:")) {
        if (noticeFailures-- > 0) return new Response("warning-outage", { status: 404 });
        notices++; return stored();
      }
      if (dataFailures-- > 0) return new Response("data-outage", { status: 404 });
      dataStores++; return stored();
    },
  });
  const args = { seat: "seat", handle: "term", agent: "agent", tokenFile, live: true };
  await bridge.pass(args); await bridge.pass(args); await bridge.pass(args); // reaches quarantine
  await bridge.pass(args); // first warning outage while cooled
  clock = 300000;
  await bridge.pass(args); // second warning outage, then data recovery
  await bridge.pass(args); // late warning is still due and canonical
  assert.equal(dataStores, 1);
  assert.equal(notices, 1);
  assert.equal(JSON.parse(fs.readFileSync(cursorFile, "utf8")).seat, 1);
  assert.equal(fs.existsSync(retryFileForSeat(cursorFile, "seat")), true);
  assert.equal(JSON.parse(fs.readFileSync(retryFileForSeat(cursorFile, "seat"), "utf8")).rows.length, 0);
});

test("an inbox read failure still retries durable accepted mail", async t => {
  const r = rig(t, n => n === 1 ? new Response("down", { status: 404 }) : stored());
  assert.equal((await r.bridge.pass(r.args)).failed, 1);
  // A new bridge sees the durable outbox even though its source read is unavailable.
  const retry = makeOrcaMailBridge({ orca: { orchestrationInbox: async () => { throw new Error("offline"); } }, api: "https://fixture.invalid", fetchImpl: async () => stored(), cursorFile: r.cursorFile });
  assert.equal((await retry.pass(r.args)).sent, 1);
  assert.equal(JSON.parse(fs.readFileSync(r.cursorFile, "utf8")).seat, 1);
});

for (const malformed of ['not-json', JSON.stringify({ seat: 'bad' }), JSON.stringify({ seat: -1 })]) {
  test(`an invalid existing cursor refuses repair-by-guessing (${malformed === 'not-json' ? 'json' : malformed.includes('-1') ? 'negative' : 'type'})`, async t => {
    const r = rig(t, () => stored());
    fs.writeFileSync(r.cursorFile, malformed, { mode: 0o600 });
    const out = await r.bridge.pass(r.args);
    assert.equal(out.failed, 1);
    assert.equal(r.calls(), 0);
    assert.equal(fs.readFileSync(r.cursorFile, 'utf8'), malformed);
  });
}

test('a malformed cached receipt cannot manufacture a confirmed frontier', async t => {
  const r = rig(t, () => new Response('outage', { status: 404 }));
  await r.bridge.pass(r.args);
  const file = retryFileForSeat(r.cursorFile, 'seat');
  const state = JSON.parse(fs.readFileSync(file, 'utf8'));
  state.rows[0].stored_id = {};
  fs.writeFileSync(file, JSON.stringify(state), { mode: 0o600 });
  assert.equal((await r.bridge.pass(r.args)).failed, 1);
  assert.equal(r.calls(), 1);
  assert.equal(fs.existsSync(r.cursorFile), false);
});

test('a permanently rejected first warning cannot starve a later warning across restarts', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-warning-fairness-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const tokenFile = path.join(dir, 'token'), cursorFile = path.join(dir, 'cursor.json');
  fs.writeFileSync(tokenFile, 'fixture', { mode: 0o600 });
  const notices = new Set();
  const options = {
    orca: { orchestrationInbox: async () => [
      { id: 'msg_a', sequence: 1, to_handle: 'term', body: 'a' },
      { id: 'msg_b', sequence: 2, to_handle: 'term', body: 'b' },
    ] }, api: 'https://fixture.invalid', cursorFile, now: () => 0,
    fetchImpl: async (_url, init) => {
      const a = JSON.parse(init.body).params.arguments;
      // Business rows need a retryable permanent failure; a request_id_conflict row is now terminal (#15).
      if (!a.request_id.startsWith('orca-mail-failure:')) return mcpFailure('send_target_not_visible');
      if (a.body.includes('msg_a')) return mcpFailure('request_id_conflict', 409);
      notices.add(a.request_id);
      return stored();
    },
  };
  const args = { seat: 'seat', handle: 'term', agent: 'agent', tokenFile, live: true };
  const bridge = makeOrcaMailBridge(options);
  await bridge.pass(args); await bridge.pass(args); await bridge.pass(args);
  for (let i = 0; i < 4; i++) await makeOrcaMailBridge(options).pass(args);
  assert.equal(notices.size, 1, 'B warning must progress even while A warning remains rejected');
  assert.equal(fs.existsSync(cursorFile), false, 'a stored diagnostic is not a stored business row');
});

test('conflicting source sequences cannot poison retained state or manufacture cursor coverage', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-sequence-conflict-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const tokenFile = path.join(dir, 'token'), cursorFile = path.join(dir, 'cursor.json');
  fs.writeFileSync(tokenFile, 'fixture', { mode: 0o600 });
  let source = [{ id: 'msg_a', sequence: 1, to_handle: 'term', body: 'a' }], calls = 0;
  const bridge = makeOrcaMailBridge({ orca: { orchestrationInbox: async () => source }, api: 'https://fixture.invalid', cursorFile,
    fetchImpl: async () => { calls++; return mcpFailure('send_target_not_visible'); } });
  const args = { seat: 'seat', handle: 'term', agent: 'agent', tokenFile, live: true };
  await bridge.pass(args);
  const file = retryFileForSeat(cursorFile, 'seat'), original = fs.readFileSync(file, 'utf8');
  source = [{ id: 'msg_b', sequence: 1, to_handle: 'term', body: 'b' }];
  const out = await bridge.pass(args);
  assert.equal(out.failed, 1);
  assert.equal(calls, 1, 'unsupported source collision must be rejected before any send');
  assert.equal(fs.readFileSync(file, 'utf8'), original, 'previous accepted row remains valid and retained');
  assert.equal(fs.existsSync(cursorFile), false);
});

test('unproven lower source rows replay without cursor rewind', async t => {
  const r = rig(t, () => stored());
  fs.writeFileSync(r.cursorFile, JSON.stringify({ seat: 50 }), { mode: 0o600 });
  const logs = [];
  const bridge = makeOrcaMailBridge({
    orca: { orchestrationInbox: async () => [{ id: 'msg_old', sequence: 1, to_handle: 'term', body: 'old source' }] },
    api: 'https://fixture.invalid', cursorFile: r.cursorFile, fetchImpl: async () => stored(), log: message => logs.push(message),
  });
  const out = await bridge.pass(r.args);
  assert.equal(out.sent, 1);
  assert.equal(out.held, undefined);
  assert.equal(JSON.parse(fs.readFileSync(r.cursorFile, 'utf8')).seat, 50);
});

test('all eligible rows are durable before the first history-warning network call', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-capture-first-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const tokenFile = path.join(dir, 'token'), cursorFile = path.join(dir, 'cursor.json');
  fs.writeFileSync(tokenFile, 'fixture', { mode: 0o600 });
  let capturedAtFirstCall;
  const bridge = makeOrcaMailBridge({
    orca: { orchestrationInbox: async () => Array.from({ length: 100 }, (_, i) => ({ id: `msg_${i+1}`, sequence: i+1, to_handle: 'term', body: 'data' })) },
    api: 'https://fixture.invalid', cursorFile, gapFile: path.join(dir, 'gap.json'),
    fetchImpl: async () => {
      if (capturedAtFirstCall === undefined) {
        const file = retryFileForSeat(cursorFile, 'seat');
        capturedAtFirstCall = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')).rows.length : 0;
      }
      return stored();
    },
  });
  await bridge.pass({ seat: 'seat', handle: 'term', agent: 'agent', tokenFile, live: true });
  assert.equal(capturedAtFirstCall, 100);
});
