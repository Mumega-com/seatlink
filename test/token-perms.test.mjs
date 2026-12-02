import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readToken } from "../lib/mupot.mjs";

const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "tokperm-"));

test("readToken: reads an owner-only file, refuses group/world-readable files and symlinks", () => {
  const ok = path.join(dir, "ok");
  fs.writeFileSync(ok, "fixture\n", { mode: 0o600 });
  assert.equal(readToken(ok), "fixture");
  const loose = path.join(dir, "loose");
  fs.writeFileSync(loose, "fixture", { mode: 0o600 });
  fs.chmodSync(loose, 0o644);
  const warns = [];
  assert.equal(readToken(loose, { seat: "s1", warn: (m) => warns.push(m) }), "");
  assert.equal(readToken(loose, { seat: "s1", warn: (m) => warns.push(m) }), "", "second read does not re-warn");
  assert.equal(warns.length, 1);
  assert.match(warns[0], /seat s1/);
  assert.doesNotMatch(warns[0], /fixture|tokperm/);
  const link = path.join(dir, "link");
  fs.symlinkSync(ok, link);
  assert.equal(readToken(link, { warn: () => {} }), "");
  assert.equal(readToken(path.join(dir, "missing")), "");
});

test("readToken: a FIFO is refused (never hangs)", async () => {
  const { execFileSync } = await import("node:child_process");
  const fifo = path.join(dir, "fifo");
  try { execFileSync("mkfifo", ["-m", "600", fifo]); } catch { return; }
  const warns = [];
  assert.equal(readToken(fifo, { warn: (m) => warns.push(m) }), "");
  assert.match(warns[0], /not a regular file/);
});
