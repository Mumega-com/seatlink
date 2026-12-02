import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// PR #35 Codex P2s at bbe957d3 on main.mjs (retirement chain). Own file and process: the state dir
// and config path are fixed when lib/state.mjs is first imported.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seatlink-activation-races-"));
const configFile = path.join(dir, "fleets.fixture.json");
process.env.ORCA_SEATLINK_STATE = dir;
process.env.ORCA_SEATLINK_CONFIG = configFile;
const writeConfig = (c) => fs.writeFileSync(configFile, JSON.stringify({ fleets: [], stream_watch_ms: 0, serve_lock: true, ...c }));

const { SERVE_LOCK_FILE } = await import("../lib/serve-lock.mjs");
const main = await import("../main.mjs");
const REALM = globalThis[Symbol.for("mupot-seatlink.activation")];

async function activate() {
  const commands = {};
  const notes = [];
  await main.default({
    log() {},
    events: { on() {} },
    commands: { register: (id, fn) => { commands[id] = fn; } },
    host: { call: async (_m, arg) => { notes.push(arg.body); } },
  });
  const status = async () => { notes.length = 0; await commands.status(); return notes[0]; };
  return { status };
}
const lockBody = () => (fs.existsSync(SERVE_LOCK_FILE) ? JSON.parse(fs.readFileSync(SERVE_LOCK_FILE, "utf8")) : null);
const deferred = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };
async function until(fn, ms = 3_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return true;
    await new Promise((r) => setTimeout(r, 10));
  }
  return false;
}
// Hold a service's drain open until the returned deferred resolves, as with a send still in flight.
const drains = [];
function slowDrain(svc) {
  const d = deferred();
  drains.push(d);
  const stop = svc.stop.bind(svc);
  svc.stop = () => d.promise.then(stop);
  return d;
}
// A failed assertion must not leave a drain open for the next test.
afterEach(async () => {
  for (const d of drains.splice(0)) d.resolve();
  await cleanup();
});
async function cleanup() {
  for (const d of drains.splice(0)) d.resolve();
  await main.deactivate();
  for (const n of fs.readdirSync(dir)) if (n.startsWith("serve.lock")) fs.rmSync(path.join(dir, n), { recursive: true, force: true });
  REALM.current = null;
}

test("main.mjs:42: a third activation during the first one's drain still ends serving, with the lock held", async () => {
  writeConfig({});
  const a = await activate();
  assert.equal(await a.status(), "no seats");
  const drainA = slowDrain(REALM.current.service);
  await activate(); // B waits for A's drain
  const c = await activate(); // C arrives while A is still draining
  await new Promise((r) => setTimeout(r, 50));
  drainA.resolve();
  assert.equal(await until(async () => (await c.status()) === "no seats"), true, `C never served: ${await c.status()}`);
  assert.equal(lockBody()?.role, "orca-plugin");
  await cleanup();
});

test("main.mjs:42 (host reload: deactivate then activate, not awaited): the latest activation serves after the drain", async () => {
  writeConfig({});
  const a = await activate();
  assert.equal(await a.status(), "no seats");
  const drainA = slowDrain(REALM.current.service);
  const d1 = main.deactivate(); // host retires A; its drain is slow
  await activate(); // B
  const d2 = main.deactivate(); // host retires B before B could start
  const c = await activate(); // C
  await new Promise((r) => setTimeout(r, 50));
  drainA.resolve();
  await d1;
  await d2;
  assert.equal(await until(async () => (await c.status()) === "no seats"), true, `C never served: ${await c.status()}`);
  assert.equal(lockBody()?.role, "orca-plugin");
  await cleanup();
});

test("main.mjs:42: retiring an activation that is still waiting for its predecessor resolves only after that predecessor drained and released", async () => {
  writeConfig({});
  const a = await activate();
  assert.equal(await a.status(), "no seats");
  const actA = REALM.current;
  const drainA = slowDrain(actA.service);
  await activate(); // B: waits for A's drain
  const actB = REALM.current;
  let retired = false;
  const retiring = actB.retire().then(() => { retired = true; });
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(retired, false, "B's retirement must keep B's place behind A's drain");
  const c = await activate(); // C: must not try the lock while A still holds it
  await new Promise((r) => setTimeout(r, 50));
  assert.match(await c.status(), /not serving/);
  drainA.resolve();
  await retiring;
  assert.equal(await until(async () => (await c.status()) === "no seats"), true, `C never served: ${await c.status()}`);
  assert.equal(REALM.current.guard?.serving, true);
  await cleanup();
});

test("main.mjs:143: an activation whose fleets.json is unreadable still retires the serving one, so a later activation serves", async () => {
  writeConfig({});
  const a = await activate();
  assert.equal(await a.status(), "no seats");
  const actA = REALM.current;
  fs.writeFileSync(configFile, "{ not json");
  const f = await activate();
  assert.match(await f.status(), /not serving: config unreadable/);
  assert.equal(await until(async () => actA.guard === null), true, "the serving activation was orphaned");
  writeConfig({});
  const g = await activate();
  assert.equal(await until(async () => (await g.status()) === "no seats"), true, `G never served: ${await g.status()}`);
  await main.deactivate();
  assert.equal(fs.existsSync(SERVE_LOCK_FILE), false, "deactivate left a lock behind");
  assert.equal(actA.guard, null);
  await cleanup();
});

test("main.mjs:101: after a transient lock-check failure, retirement still waits for the loss handler's drain before releasing", async (t) => {
  writeConfig({});
  t.mock.timers.enable({ apis: ["setInterval"] }); // the guard's 15 s lock check
  const a = await activate();
  assert.equal(await a.status(), "no seats");
  const actA = REALM.current;
  const tokenA = lockBody().token;
  const drainA = slowDrain(actA.service);
  // The lock is briefly unreadable at the 15 s check (EIO, or moved and back): onLost starts a drain.
  fs.renameSync(SERVE_LOCK_FILE, `${SERVE_LOCK_FILE}.away`);
  t.mock.timers.tick(15_000);
  fs.renameSync(`${SERVE_LOCK_FILE}.away`, SERVE_LOCK_FILE);
  assert.equal(actA.guard.serving, false);
  const b = await activate(); // B arrives while A's loss drain is still out
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(lockBody()?.token, tokenA, "A's lock was released while its send was still in flight");
  assert.match(await b.status(), /not serving/);
  drainA.resolve();
  assert.equal(await until(async () => (await b.status()) === "no seats"), true, `B never served: ${await b.status()}`);
  assert.notEqual(lockBody()?.token, tokenA);
  t.mock.timers.reset();
  await cleanup();
});
