import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const OWNED = JSON.stringify(path.join(import.meta.dirname, "fixtures/owned.mjs"));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

test("a program a test started ends when the test process is killed", async (t) => {
  // Stands for a test file: starts a program that never ends by itself, says its pid, waits.
  const src = `import { spawnOwned } from ${OWNED};
    const child = spawnOwned(["-e", "setInterval(() => {}, 100); console.log('up')"], { stdio: ["ignore", "pipe", "ignore"] });
    child.stdout.once("data", () => console.log(child.pid));
    setInterval(() => {}, 100);`;
  const file = spawn(process.execPath, ["--input-type=module", "-e", src], { stdio: ["ignore", "pipe", "inherit"] });
  const pid = await new Promise((r) => file.stdout.once("data", (d) => r(Number(d))));
  t.after(() => alive(pid) && process.kill(pid, "SIGKILL"));
  assert.ok(alive(pid));
  file.kill("SIGKILL");
  for (const end = Date.now() + 5_000; alive(pid) && Date.now() < end; ) await new Promise((r) => setTimeout(r, 50));
  assert.equal(alive(pid), false);
});

test("a shell of the installer tests, and what it starts, ends when the test process is killed", { skip: process.platform === "win32" }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seatlink-owned-"));
  fs.mkdirSync(path.join(dir, "tools"));
  fs.symlinkSync("/bin/sh", path.join(dir, "tools/sh"));
  const said = path.join(dir, "pid");
  const node = `${JSON.stringify(process.execPath)} -e 'require("fs").writeFileSync(process.env.SAID, String(process.pid)); setInterval(() => {}, 100)'`;
  const src = `import { run } from ${JSON.stringify(path.join(import.meta.dirname, "fixtures/installer.mjs"))};
    run({ tools: ${JSON.stringify(path.join(dir, "tools"))}, d: ${JSON.stringify(dir)}, env: { PATH: "/usr/bin:/bin", SAID: ${JSON.stringify(said)} } }, ${JSON.stringify(node)});
    setInterval(() => {}, 100);`;
  const file = spawn(process.execPath, ["--input-type=module", "-e", src], { stdio: ["ignore", "ignore", "inherit"] });
  t.after(() => file.kill("SIGKILL"));
  for (const end = Date.now() + 10_000; !fs.existsSync(said) && Date.now() < end; ) await new Promise((r) => setTimeout(r, 50));
  const pid = Number(fs.readFileSync(said, "utf8"));
  t.after(() => alive(pid) && process.kill(pid, "SIGKILL"));
  assert.ok(alive(pid));
  file.kill("SIGKILL");
  for (const end = Date.now() + 5_000; alive(pid) && Date.now() < end; ) await new Promise((r) => setTimeout(r, 50));
  assert.equal(alive(pid), false);
});
