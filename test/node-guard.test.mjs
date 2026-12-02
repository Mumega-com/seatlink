import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

// PR #35 Codex P2 at bbe957d3 (launchd/README.md:19): the headless runner needs Node 22+
// (import.meta.dirname, globalThis.WebSocket). On an older Node it must say so and exit in a way
// the LaunchAgent does not restart, instead of crash-looping under KeepAlive.

const HEADLESS = new URL("../run-headless.mjs", import.meta.url).pathname;
const PLIST = new URL("../launchd/com.mumega.mupot-seatlink.plist", import.meta.url).pathname;

function run(args, env, ms = 8_000) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, args, { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    p.stderr.on("data", (d) => (stderr += d));
    const timer = setTimeout(() => p.kill("SIGKILL"), ms);
    p.on("exit", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stderr });
    });
  });
}

test("launchd/README.md:19: on a runtime without globalThis.WebSocket the real run-headless.mjs exits 0 at once with a clear message and touches no state", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seatlink-node-guard-"));
  const config = path.join(dir, "fleets.json");
  fs.writeFileSync(config, JSON.stringify({ fleets: [], serve_lock: true }));
  const r = await run(["--import", "data:text/javascript,delete globalThis.WebSocket", HEADLESS], { ORCA_SEATLINK_STATE: dir, ORCA_SEATLINK_CONFIG: config });
  assert.equal(r.signal, null, `the runner kept running instead of exiting (stderr: ${r.stderr})`);
  assert.equal(r.code, 0, "exit 0, so KeepAlive { SuccessfulExit: false } does not restart it");
  assert.match(r.stderr, /needs Node 22 or later/);
  assert.match(r.stderr, /globalThis\.WebSocket/);
  assert.deepEqual(fs.readdirSync(dir).sort(), ["fleets.json"], "no lock, mutex or log was created");
});

test("launchd/README.md:19: runtimeProblem names what an old Node lacks, and nothing on this runtime", async () => {
  const { runtimeProblem, MIN_NODE_MAJOR } = await import("../lib/node-guard.mjs");
  assert.equal(MIN_NODE_MAJOR, 22);
  assert.equal(runtimeProblem(), null);
  const old = runtimeProblem({ version: "v18.20.8", hasDirname: false, hasWebSocket: false });
  assert.match(old, /needs Node 22 or later \(this is v18\.20\.8/);
  assert.match(old, /import\.meta\.dirname/);
  assert.match(old, /globalThis\.WebSocket/);
  assert.match(runtimeProblem({ version: "v21.7.3", hasDirname: true, hasWebSocket: false }), /Node 22 or later/);
});

test("launchd/README.md:19: the LaunchAgent restarts only a non-zero exit (crash, exit 75), so an exit 0 does not loop", () => {
  const xml = fs.readFileSync(PLIST, "utf8").replace(/<!--[\s\S]*?-->/g, "");
  assert.match(xml, /<key>KeepAlive<\/key>\s*<dict>\s*<key>SuccessfulExit<\/key>\s*<false\/>\s*<\/dict>/);
});

test("run-headless.mjs imports the Node guard before any module that needs Node 22", () => {
  const firstImport = fs.readFileSync(HEADLESS, "utf8").split("\n").find((l) => l.startsWith("import "));
  assert.equal(firstImport, 'import "./lib/node-guard.mjs";');
});
