// The launcher's harness table. A missing entry is not a soft failure: `seatCommand` throws and
// `bin/fleet up` stops with "unknown harness" before any terminal exists, so the table is part of
// the launcher's contract and is tested directly.

import { test } from "node:test";
import assert from "node:assert/strict";
import { seatCommand, HARNESS_NAMES } from "../lib/harness.mjs";

const spec = (harness, extra = {}) => ({ seat: "probe", harness, cwd: "/tmp/probe dir", ...extra });

test("pi launches fresh with the plain binary", () => {
  assert.equal(seatCommand(spec("pi")), `cd '/tmp/probe dir' && pi`);
});

test("pi resumes through --session, never --resume", () => {
  const cmd = seatCommand(spec("pi", { session: "5eed000b-0000-4000-8000-00000000000b" }), { resume: true });
  assert.equal(cmd, `cd '/tmp/probe dir' && pi --session '5eed000b-0000-4000-8000-00000000000b'`);
  // `pi --resume` is interactive selection and would hang a non-interactive `up`.
  assert.equal(cmd.includes("--resume"), false);
});

test("resume is ignored when the seat records no session", () => {
  assert.equal(seatCommand(spec("pi"), { resume: true }), `cd '/tmp/probe dir' && pi`);
});

test("a cwd with a quote cannot break out of the command", () => {
  const cmd = seatCommand({ seat: "probe", harness: "pi", cwd: "/tmp/it's here" });
  assert.equal(cmd, `cd '/tmp/it'\\''s here' && pi`);
});

test("every registered harness builds a command, and unknown harnesses still refuse", () => {
  for (const name of HARNESS_NAMES) {
    assert.equal(typeof seatCommand(spec(name)), "string", name);
    assert.equal(seatCommand(spec(name)).startsWith("cd "), true, name);
  }
  assert.throws(() => seatCommand(spec("not-a-harness")), /unknown harness not-a-harness/);
});
