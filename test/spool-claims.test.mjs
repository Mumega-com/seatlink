import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { makeSpool } from "../lib/spool.mjs";

const AGENT = "5eed000a-0000-4000-8000-00000000000a";
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "spool-claims-"));
const tokenFile = () => {
  const file = path.join(tmp(), "token");
  fs.writeFileSync(file, "test-token\n", { mode: 0o600 });
  return file;
};
const spoolDir = () => { const dir = tmp(); fs.chmodSync(dir, 0o700); return dir; };
function fakeMupot({ fail = 0, onSend } = {}) {
  const calls = [], records = new Map(); let failures = fail;
  const fetchImpl = async (_url, init) => {
    const args = JSON.parse(init.body).params.arguments; calls.push(args); await onSend?.(args);
    if (failures-- > 0) return new Response("no", { status: 503 });
    const old = records.get(args.request_id), row = old ?? { id: `m${records.size + 1}`, body: args.body, requestId: args.request_id };
    records.set(args.request_id, row);
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: JSON.stringify({ id: row.id, duplicate: Boolean(old) }) }] } }), { status: 200 });
  };
  return { calls, records, fetchImpl };
}
const spoolFor = (dir, mupot) => makeSpool({ dir, toAgent: AGENT, tokenFile: tokenFile(), api: "https://mupot.test", fetchImpl: mupot.fetchImpl, uid: process.getuid(), log: () => {} });

test("quoted alert body never exceeds Mupot's 8000-character cap", async () => {
  const dir = spoolDir(); fs.writeFileSync(path.join(dir, "newlines.txt"), "x\n".repeat(2000));
  const mupot = fakeMupot(); await spoolFor(dir, mupot).pass(); const [call] = mupot.calls;
  assert.ok(call.body.length <= 8000, `body was ${call.body.length}`);
  const lines = call.body.split("\n");
  for (const line of lines.slice(lines.indexOf("--- quoted below ---") + 1)) assert.match(line, /^> /);
  assert.match(call.body, /> \[truncated\]$/);
});
test("an atomically claimed original is sent while a producer replacement stays queued", async () => {
  const dir = spoolDir(), source = path.join(dir, "alert.txt"); fs.writeFileSync(source, "original");
  const mupot = fakeMupot({ onSend: () => fs.writeFileSync(source, "replacement") }), spool = spoolFor(dir, mupot);
  await spool.pass(); assert.match(mupot.calls[0].body, /> original/); assert.equal(fs.readFileSync(source, "utf8"), "replacement");
  await spool.pass(); assert.match(mupot.calls[1].body, /> replacement/);
});
test("a replacement at the old check/mkdir boundary is the claimed payload, not an archived source", async () => {
  const dir = spoolDir(), source = path.join(dir, "alert.txt"); fs.writeFileSync(source, "old payload");
  const realMkdir = fs.mkdirSync;
  fs.mkdirSync = (target, ...args) => {
    const result = realMkdir(target, ...args);
    if (path.dirname(String(target)).endsWith(`${path.sep}.processing`)) fs.writeFileSync(source, "boundary replacement");
    return result;
  };
  const mupot = fakeMupot();
  try { await spoolFor(dir, mupot).pass(); } finally { fs.mkdirSync = realMkdir; }
  assert.match(mupot.calls[0].body, /> boundary replacement/);
  assert.doesNotMatch(mupot.calls[0].body, /old payload/);
  assert.equal(fs.existsSync(source), false, "the replacement itself was claimed and archived");
});
test("failed-send claim resumes after restart with its persisted request id", async () => {
  const dir = spoolDir(); fs.writeFileSync(path.join(dir, "alert.txt"), "retry me"); const mupot = fakeMupot({ fail: 1 });
  await spoolFor(dir, mupot).pass(); assert.equal(fs.existsSync(path.join(dir, "alert.txt")), false, "source was claimed before send");
  await spoolFor(dir, mupot).pass(); assert.equal(mupot.calls.length, 2); assert.equal(mupot.calls[0].request_id, mupot.calls[1].request_id); assert.equal(mupot.records.size, 1);
});
test("archive failure leaves the claim for a stable-id retry", async () => {
  const dir = spoolDir(); fs.writeFileSync(path.join(dir, "alert.txt"), "archive me"); const mupot = fakeMupot(), realRename = fs.renameSync;
  fs.renameSync = (from, to) => { if (String(from).includes(`${path.sep}.processing${path.sep}`) && String(to).includes(`${path.sep}sent${path.sep}`)) throw Object.assign(new Error("EXDEV"), { code: "EXDEV" }); return realRename(from, to); };
  try { await spoolFor(dir, mupot).pass(); } finally { fs.renameSync = realRename; }
  await spoolFor(dir, mupot).pass(); assert.equal(mupot.calls.length, 1, "confirmed delivery resumes archive without another send"); assert.equal(mupot.records.size, 1);
});

test("empty pre-claim crash remnants cannot permanently starve a retained alert", async () => {
  const dir = spoolDir(), processing = path.join(dir, ".processing");
  fs.mkdirSync(processing, { mode: 0o700 });
  for (let i = 0; i < 500; i++) fs.mkdirSync(path.join(processing, `00000000-0000-4000-8000-${i.toString(16).padStart(12, "0")}`), { mode: 0o700 });
  const claim = path.join(processing, "ffffffff-ffff-4fff-8fff-ffffffffffff");
  fs.mkdirSync(claim, { mode: 0o700 });
  fs.writeFileSync(path.join(claim, "alert.txt"), "retained before crash");
  const mupot = fakeMupot(), spool = spoolFor(dir, mupot);
  await spool.pass();
  await spool.pass();
  assert.equal(mupot.records.size, 1, "empty claims must clear so the next scan reaches pending content");
});

test("invalid private entries cannot hide a valid retained claim behind a scan window", async () => {
  const dir = spoolDir(), processing = path.join(dir, ".processing");
  fs.mkdirSync(processing, { mode: 0o700 });
  for (let i = 0; i < 500; i++) fs.mkdirSync(path.join(processing, `bad-${String(i).padStart(4, "0")}`), { mode: 0o700 });
  const claim = path.join(processing, "ffffffff-ffff-4fff-8fff-ffffffffffff");
  fs.mkdirSync(claim, { mode: 0o700 });
  fs.writeFileSync(path.join(claim, "alert.txt"), "valid retained alert");
  const mupot = fakeMupot();
  await spoolFor(dir, mupot).pass();
  assert.equal(mupot.records.size, 1);
});

test("skipped producer entries cannot hide a valid alert behind a scan window", async () => {
  const dir = spoolDir();
  for (let i = 0; i < 500; i++) fs.symlinkSync("/nonexistent", path.join(dir, `bad-${String(i).padStart(4, "0")}`));
  fs.writeFileSync(path.join(dir, "z-alert.txt"), "valid producer alert");
  const mupot = fakeMupot();
  await spoolFor(dir, mupot).pass();
  assert.equal(mupot.records.size, 1);
});

test("twenty confirmed but unarchivable claims do not starve a new alert", async () => {
  const dir = spoolDir();
  for (let i = 0; i < 20; i++) fs.writeFileSync(path.join(dir, `a-${String(i).padStart(2, "0")}.txt`), `alert-${i}`);
  const mupot = fakeMupot(), spool = spoolFor(dir, mupot), realRename = fs.renameSync;
  fs.renameSync = (from, to) => {
    if (String(from).includes(`${path.sep}.processing${path.sep}`) && String(to).includes(`${path.sep}sent${path.sep}`)) throw Object.assign(new Error("EACCES"), { code: "EACCES" });
    return realRename(from, to);
  };
  try {
    await spool.pass();
    assert.equal(mupot.records.size, 20);
    fs.writeFileSync(path.join(dir, "z-new.txt"), "new alert");
    await spool.pass();
    assert.equal(mupot.records.size, 21, "archive retries cannot use the eligible send budget");
    assert.equal(mupot.calls.length, 21, "already confirmed claims are not resent");
  } finally { fs.renameSync = realRename; }
  await spool.pass(); await spool.pass();
  assert.equal(mupot.calls.length, 21);
  assert.equal(fs.readdirSync(path.join(dir, "sent")).length, 21);
});

test("an unreadable producer file stays unclaimed while readable alerts continue", async () => {
  const dir = spoolDir(), locked = path.join(dir, "locked.txt");
  fs.writeFileSync(locked, "unreadable fixture");
  fs.writeFileSync(path.join(dir, "other.txt"), "readable fixture");
  const mupot = fakeMupot(), realOpen = fs.openSync;
  fs.openSync = (file, ...args) => {
    if (String(file).endsWith(`${path.sep}locked.txt`)) throw Object.assign(new Error("EACCES"), { code: "EACCES" });
    return realOpen(file, ...args);
  };
  try { await spoolFor(dir, mupot).pass(); } finally { fs.openSync = realOpen; }
  assert.equal(fs.existsSync(locked), true, "ordinary unreadable files must not move into private claims");
  assert.equal(mupot.records.size, 1);
});
