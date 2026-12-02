import { test } from "node:test";
import assert from "node:assert/strict";
import { makeOperatorNotifier } from "../lib/operator-notify.mjs";

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// The script's own name sets the receipt it must print: "<name without .sh>: delivered, message_id <n>".
// A real file owned by this user, mode 700: the notifier checks that before every run.
const SCRIPT = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "notify-")), "notify-ops.sh");
fs.writeFileSync(SCRIPT, "#!/bin/sh\n", { mode: 0o700 });

function execResult({ error = null, stdout = "", stderr = "" } = {}) {
  const calls = [];
  const execFileImpl = (file, args, options, callback) => {
    calls.push({ file, args, options });
    callback(error, stdout, stderr);
  };
  return { execFileImpl, calls };
}

test("uses the configured script through execFile with a bounded plain body and requires a positive delivery id", async () => {
  const fake = execResult({ stdout: "notify-ops: delivered, message_id 42\n" });
  const notify = makeOperatorNotifier({ execFileImpl: fake.execFileImpl, script: SCRIPT });
  assert.deepEqual(await notify({ key: "stable-row-key", body: "static operator warning" }), { ok: true });
  assert.deepEqual(fake.calls, [{
    file: SCRIPT,
    args: ["static operator warning"],
    options: { timeout: 15_000, encoding: "utf8", shell: false },
  }]);
});

for (const stdout of ["notify-ops: delivered, message_id 0\n", "notify-ops: delivered, message_id no\n", "other output\n"]) {
  test(`does not claim delivery without a positive marker: ${JSON.stringify(stdout)}`, async () => {
    const fake = execResult({ stdout });
    const result = await makeOperatorNotifier({ execFileImpl: fake.execFileImpl, script: SCRIPT })({ key: "k", body: "static" });
    assert.deepEqual(result, { ok: false });
  });
}

test("refuses oversize or non-string bodies without executing", async () => {
  const fake = execResult({ stdout: "notify-ops: delivered, message_id 1\n" });
  const notify = makeOperatorNotifier({ execFileImpl: fake.execFileImpl, script: SCRIPT });
  assert.deepEqual(await notify({ key: "k", body: "x".repeat(2001) }), { ok: false });
  assert.deepEqual(await notify({ key: "k", body: { untrusted: true } }), { ok: false });
  assert.equal(fake.calls.length, 0);
});

test("nonzero failures and script output are reduced to a generic false result", async () => {
  const fake = execResult({ error: Object.assign(new Error("secret stderr"), { code: 1 }), stdout: "notify-ops: delivered, message_id 42\n", stderr: "also secret" });
  const result = await makeOperatorNotifier({ execFileImpl: fake.execFileImpl, script: SCRIPT })({ key: "k", body: "static" });
  assert.deepEqual(result, { ok: false });
  assert.deepEqual(Object.keys(result), ["ok"]);
});

test("another script's receipt does not count, and with no script nothing runs", async () => {
  const other = execResult({ stdout: "notify-someone-else: delivered, message_id 9\n" });
  assert.deepEqual(await makeOperatorNotifier({ execFileImpl: other.execFileImpl, script: SCRIPT })({ key: "k", body: "b" }), { ok: false });
  const none = execResult({ stdout: "x" });
  assert.deepEqual(await makeOperatorNotifier({ execFileImpl: none.execFileImpl, script: null })({ key: "k", body: "b" }), { ok: false });
  assert.equal(none.calls.length, 0);
});

test("a script that is group/other-writable, missing or not a file is never run", async () => {
  const fake = execResult({ stdout: "notify-loose: delivered, message_id 5\n" });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "notify-"));
  const loose = path.join(dir, "notify-loose.sh");
  fs.writeFileSync(loose, "#!/bin/sh\n", { mode: 0o700 });
  fs.chmodSync(loose, 0o702);
  for (const script of [loose, path.join(dir, "missing.sh"), dir]) {
    assert.deepEqual(await makeOperatorNotifier({ execFileImpl: fake.execFileImpl, script })({ key: "k", body: "b" }), { ok: false });
  }
  assert.equal(fake.calls.length, 0);
});
