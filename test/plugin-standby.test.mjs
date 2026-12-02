import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Own file and process: the state dir and config path are fixed when lib/state.mjs is first imported.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seatlink-plugin-standby-"));
const configFile = path.join(dir, "fleets.fixture.json");
process.env.ORCA_SEATLINK_STATE = dir;
process.env.ORCA_SEATLINK_CONFIG = configFile;
const writeConfig = (c) => fs.writeFileSync(configFile, JSON.stringify({ fleets: [], stream_watch_ms: 0, serve_lock: true, ...c }));

const { SERVE_LOCK_FILE, currentBootId, processStartTime } = await import("../lib/serve-lock.mjs");
const main = await import("../main.mjs");

// Activate the real plugin entry with a fake host, counting every timer created during activate.
async function activate() {
  const handlers = {};
  const commands = {};
  const notes = [];
  const timers = [];
  const real = { setInterval: globalThis.setInterval, setTimeout: globalThis.setTimeout };
  globalThis.setInterval = (...a) => { timers.push("interval"); return real.setInterval(...a); };
  globalThis.setTimeout = (...a) => { timers.push("timeout"); return real.setTimeout(...a); };
  try {
    await main.default({
      log() {},
      events: { on: (name, fn) => { handlers[name] = fn; } },
      commands: { register: (id, fn) => { commands[id] = fn; } },
      host: { call: async (_m, arg) => { notes.push(arg.body); } },
    });
  } finally {
    Object.assign(globalThis, real);
  }
  const status = async () => { notes.length = 0; await commands.status(); return notes[0]; };
  return { handlers, commands, notes, timers, status };
}
const lockBody = () => (fs.existsSync(SERVE_LOCK_FILE) ? JSON.parse(fs.readFileSync(SERVE_LOCK_FILE, "utf8")) : null);
async function until(fn, ms = 5_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return true;
    await new Promise((r) => setTimeout(r, 20));
  }
  return false;
}

test('"serve": "launchd": the plugin never serves, never touches the lock and polls nothing', async () => {
  writeConfig({ serve: "launchd" });
  const a = await activate();
  assert.equal(fs.existsSync(SERVE_LOCK_FILE), false);
  assert.deepEqual(a.timers, []);
  a.handlers["agent.status.changed"]({ paneKey: "x", worktreeId: "y", state: "done" });
  assert.match(await a.status(), /not serving: fleets.json "serve": "launchd"/);
  await main.deactivate();
});

test("default config, another live server holds the lock: the plugin refuses at startup, polls nothing, leaves the lock alone", async () => {
  writeConfig({});
  // A live process (our parent) with its real identity holds the lock as the headless runner.
  fs.writeFileSync(SERVE_LOCK_FILE, JSON.stringify({ token: "t", pid: process.ppid, role: "headless", bootId: currentBootId(), startTime: processStartTime(process.ppid) }) + "\n", { mode: 0o600 });
  const before = fs.readFileSync(SERVE_LOCK_FILE, "utf8");
  const a = await activate();
  assert.deepEqual(a.timers, [], "a refused plugin must not poll for a takeover");
  a.handlers["agent.status.changed"]({ paneKey: "x", worktreeId: "y", state: "done" });
  assert.match(await a.status(), /not serving: headless pid \d+ serves this host/);
  await main.deactivate();
  assert.equal(fs.readFileSync(SERVE_LOCK_FILE, "utf8"), before);
  fs.unlinkSync(SERVE_LOCK_FILE);
});

test("default config, no other server: the plugin serves as before and releases the lock on deactivate", async () => {
  writeConfig({});
  const a = await activate();
  assert.equal(lockBody().role, "orca-plugin");
  assert.equal(await a.status(), "no seats"); // serving, no seats configured in the fixture
  await main.deactivate();
  assert.equal(fs.existsSync(SERVE_LOCK_FILE), false);
});

test("P2-2: a second activation in the same process waits for the first to drain, then serves; the first can no longer stop it", async () => {
  writeConfig({});
  const first = await activate();
  assert.equal(await first.status(), "no seats");
  const firstToken = lockBody().token;
  const firstAct = globalThis[Symbol.for("mupot-seatlink.activation")].current;
  const second = await activate(); // same process, the first is still serving
  assert.equal(await until(async () => (await second.status()) === "no seats"), true, "the second activation never served");
  assert.notEqual(lockBody().token, firstToken, "the second activation holds its own lock");
  assert.match(await first.status(), /not serving: deactivated/);
  // Long after the first activation's 15 s check would have fired, the second still serves:
  // the first's guard was stopped with it, so its onLost can never stop the second's service.
  const g = globalThis[Symbol.for("mupot-seatlink.activation")].current;
  assert.notEqual(g, firstAct);
  assert.ok(g?.guard, "current activation has a live guard");
  assert.equal(firstAct.guard, null, "the first activation's guard (and its 15 s check) is stopped");
  assert.equal(firstAct.service, null);
  assert.equal(await second.status(), "no seats");
  await main.deactivate(); // this module's own (latest) activation
  assert.equal(fs.existsSync(SERVE_LOCK_FILE), false);
});

test("P2-2: a lock held by a live activation in this process is never replaced by another lock instance", async () => {
  const { makeServeLock } = await import("../lib/serve-lock.mjs");
  const a = makeServeLock({ role: "orca-plugin" });
  const b = makeServeLock({ role: "orca-plugin" });
  assert.equal(a.acquire().ok, true);
  assert.equal(b.acquire().ok, false, "same pid, but a's activation is still live");
  a.release();
  assert.equal(b.acquire().ok, true);
  b.release();
});

test("P2-2: a lock left by an activation of this process that is gone (never released) is reclaimed at startup", async () => {
  const { makeServeLock } = await import("../lib/serve-lock.mjs");
  fs.writeFileSync(SERVE_LOCK_FILE, JSON.stringify({ token: "gone-activation", pid: process.pid, role: "orca-plugin", bootId: currentBootId(), startTime: processStartTime(process.pid) }) + "\n", { mode: 0o600 });
  const l = makeServeLock({ role: "orca-plugin" });
  assert.equal(l.acquire().ok, true);
  l.release();
});

test("P2-c (reactivate): three activations during a slow drain end with the last one serving, never with no server", async () => {
  writeConfig({});
  const REALM = globalThis[Symbol.for("mupot-seatlink.activation")];
  const a = await activate();
  assert.equal(await a.status(), "no seats");
  const actA = REALM.current;
  // Make A's drain slow, as with a send still in flight.
  const svc = actA.service;
  const stop = svc.stop.bind(svc);
  svc.stop = () => new Promise((r) => setTimeout(r, 300)).then(stop);
  const b = await activate(); // B: retires A (slow drain)
  const actB = REALM.current;
  const c = await activate(); // C: arrives while A is still draining
  const actC = REALM.current;
  assert.notEqual(actB, actA);
  assert.notEqual(actC, actB);
  assert.equal(await until(async () => (await c.status()) === "no seats", 5_000), true, `C never served: ${await c.status()}`);
  assert.equal(actC.guard?.serving, true);
  assert.match(await a.status(), /not serving/);
  assert.match(await b.status(), /not serving/);
  assert.equal(lockBody().role, "orca-plugin");
  await main.deactivate();
  assert.equal(fs.existsSync(SERVE_LOCK_FILE), false);
});

test('default config (no serve_lock): the plugin serves exactly as 0.1.12 — no lock file, no mutex, no lock timer', async () => {
  writeConfig({ serve_lock: undefined });
  // Even a live lock from another server is not consulted.
  fs.writeFileSync(SERVE_LOCK_FILE, JSON.stringify({ token: "t", pid: process.ppid, role: "headless", bootId: currentBootId(), startTime: processStartTime(process.ppid) }) + "\n", { mode: 0o600 });
  const before = fs.readFileSync(SERVE_LOCK_FILE, "utf8");
  const a = await activate();
  assert.equal(await a.status(), "no seats");
  assert.deepEqual(a.timers, [], "no lock-check interval");
  assert.equal(fs.readFileSync(SERVE_LOCK_FILE, "utf8"), before);
  await main.deactivate();
  assert.equal(fs.readFileSync(SERVE_LOCK_FILE, "utf8"), before);
  fs.unlinkSync(SERVE_LOCK_FILE);
  assert.deepEqual(fs.readdirSync(dir).filter((n) => n.startsWith("serve.lock")), []);
});

test('"serve": "launchd" still never serves with serve_lock off', async () => {
  writeConfig({ serve: "launchd", serve_lock: undefined });
  const a = await activate();
  assert.match(await a.status(), /not serving: fleets.json "serve": "launchd"/);
  await main.deactivate();
  assert.deepEqual(fs.readdirSync(dir).filter((n) => n.startsWith("serve.lock")), []);
});
