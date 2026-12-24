#!/usr/bin/env node
// A fake `orca` program for tests: prints the real shapes of the few commands the same-chat proof uses.
// What it answers comes from the JSON file named by FAKE_ORCA_WORLD: { answers: { "<key>": <result or [results]> } }
// with the keys "orch:send", "bot:chats", "agent:show", "orch:inbox", "orch:run-show". An array is a queue
// (the last entry repeats). Every call is appended, one JSON line, to the file named by FAKE_ORCA_LOG.
import fs from "node:fs";

const args = process.argv.slice(2);
const key = args[0] === "orchestration" ? `orch:${args[1]}` : `${args[0]}:${args[1]}`;
fs.appendFileSync(process.env.FAKE_ORCA_LOG, JSON.stringify({ key, args, cwd: process.cwd() }) + "\n");
const calls = fs.readFileSync(process.env.FAKE_ORCA_LOG, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((c) => c.key === key).length;
const world = JSON.parse(fs.readFileSync(process.env.FAKE_ORCA_WORLD, "utf8"));
let a = world.answers?.[key];
if (Array.isArray(a)) a = a[Math.min(calls - 1, a.length - 1)];
if (a === undefined || a === null) {
  console.log(JSON.stringify({ ok: false, error: { code: "not_found", message: "nothing here" } }));
  process.exit(1);
}
console.log(JSON.stringify({ ok: true, result: a }));
