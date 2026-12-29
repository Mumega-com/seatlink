// 0.2.1: the always-on background service is the default for a new `seatlink init`; plugin
// serving is the explicit opt-out; an existing host is never switched by itself.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { makeTestIo } from "../lib/setup/io.mjs";
import { main } from "../lib/setup/cli.mjs";
import { uninstallCommands, UNIT_NAME } from "../lib/setup/service-install.mjs";
import { herdrSeatlinkRunning } from "../lib/service.mjs";
import { publicKeyX } from "../lib/setup/hostkey.mjs";
import { whoamiServer } from "./fixtures/whoami-server.mjs";

const ROOT = path.join(import.meta.dirname, "..");
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "seatlink-daemon-"));
const NO_SIBLING = "/nonexistent/seatlink-test/fleets.json";
const A = "aaaaaaaa-1111-4111-8111-111111111111";
const HOST = "0f0e0d0c-1111-4222-8333-444455556666";
const BOTS = [{ id: "cccccccc-3333-4333-8333-333333333333", name: "Helper", agent: "claude", paused: false }];

function fakeRun(table = {}) {
  const calls = [];
  const run = async (cmd, args) => {
    const line = [cmd, ...args].join(" ");
    calls.push(line);
    if (args.at(-1) === "--help") return { ok: true, code: 0, stdout: "Usage: orca bot list [--json]", stderr: "" };
    if (args[0] === "bot" && args[1] === "list") return { ok: true, code: 0, stdout: JSON.stringify({ ok: true, result: { bots: BOTS } }), stderr: "" };
    for (const [k, v] of Object.entries(table)) if (line.startsWith(k)) return { ok: true, code: 0, stdout: "", stderr: "", ...v };
    if (cmd === "pgrep") return { ok: false, code: 1, stdout: "", stderr: "" };
    return { ok: true, code: 0, stdout: "", stderr: "" };
  };
  run.calls = calls;
  return run;
}
const ABSENT = { "systemctl --user show -p LoadState": { stdout: "not-found\n" } };
const deps = (home, over = {}) => ({ home, env: { HOME: home }, siblingConfig: NO_SIBLING, platform: "linux", uid: process.getuid(), hostName: "guestbox", orcaCli: "/usr/bin/orca", node: "/usr/bin/node", pluginDir: ROOT, stateDir: path.join(home, "state"), fetchImpl: async () => { throw new Error("no network"); }, ...over });
const cfgFile = (home) => path.join(home, ".config/orca-seatlink/fleets.json");
const unitFile = (home) => path.join(home, ".config/systemd/user", UNIT_NAME);
const started = (calls) => calls.some((c) => c === `systemctl --user restart ${UNIT_NAME}`);

test("a new init installs and starts the background service by default (serve: headless, serve_lock)", async () => {
  const home = tmp();
  const run = fakeRun({ ...ABSENT, "systemctl --user is-active": { stdout: "active\n" } });
  const io = makeTestIo();
  assert.equal(await main(["init", "--yes", "--bot", `Helper=${A}`, "--host-id", HOST], { io, ...deps(home, { run }) }), 0, io.text());
  const cfg = JSON.parse(fs.readFileSync(cfgFile(home), "utf8"));
  assert.deepEqual([cfg.serve, cfg.serve_lock], ["headless", true]);
  assert.ok(fs.existsSync(unitFile(home)));
  assert.ok(started(run.calls), run.calls.join("\n"));
  assert.match(io.text(), /Background service running/);
});

test("init says running only when the service manager confirms it", async () => {
  const home = tmp();
  const run = fakeRun({ ...ABSENT, "systemctl --user is-active": { stdout: "activating\n" } });
  const io = makeTestIo();
  assert.equal(await main(["init", "--yes", "--bot", `Helper=${A}`, "--host-id", HOST], { io, ...deps(home, { run }) }), 0, io.text());
  assert.doesNotMatch(io.text(), /Background service running/);
  assert.match(io.text(), /not confirmed running yet[\s\S]*seatlink service status/);
});

test("before approval the service is still installed and waits; once approved, a re-run of init saves the host and restarts it", async () => {
  const home = tmp();
  const run = fakeRun({ ...ABSENT, "systemctl --user is-active": { stdout: "active\n" } });
  const io = makeTestIo();
  const srv = whoamiServer({ tenant: "mumega" });
  assert.equal(await main(["init", "--yes", "--bot", `Helper=${A}`], { io, ...deps(home, { run, fetchImpl: srv.fetchImpl }) }), 0, io.text());
  const cfg = JSON.parse(fs.readFileSync(cfgFile(home), "utf8"));
  assert.deepEqual([cfg.serve, cfg.serve_lock, cfg.fleets[0].host_agent_id], ["headless", true, undefined]);
  assert.ok(fs.existsSync(unitFile(home)));
  assert.ok(started(run.calls));
  assert.match(io.text(), /It waits for mupot to approve this computer, checking now and then/);
  assert.doesNotMatch(io.text(), /--host-id/);
  // The admin registers the key. The second run finds the host by itself; the unit is ours now, so it is restarted.
  srv.register(publicKeyX(path.join(home, ".config/orca-seatlink/host-key.jwk")), HOST);
  const again = fakeRun({ "systemctl --user show -p LoadState": { stdout: "loaded\n" }, "systemctl --user show -p FragmentPath": { stdout: unitFile(home) + "\n" }, "systemctl --user is-active": { stdout: "active\n" } });
  const io2 = makeTestIo();
  assert.equal(await main(["init", "--yes", "--bot", `Helper=${A}`], { io: io2, ...deps(home, { run: again, fetchImpl: srv.fetchImpl }) }), 0, io2.text());
  assert.equal(JSON.parse(fs.readFileSync(cfgFile(home), "utf8")).fleets[0].host_agent_id, HOST);
  assert.match(io2.text(), /mupot has approved this computer/);
  assert.ok(started(again.calls), "restarted so it connects with the host");
});

test("--no-service is the explicit opt-out: the Orca plugin serves, no serve keys, no service touched", async () => {
  const home = tmp();
  const run = fakeRun(ABSENT);
  const io = makeTestIo();
  assert.equal(await main(["init", "--yes", "--no-service", "--bot", `Helper=${A}`, "--host-id", HOST], { io, ...deps(home, { run }) }), 0, io.text());
  const cfg = JSON.parse(fs.readFileSync(cfgFile(home), "utf8"));
  assert.equal(cfg.serve, undefined);
  assert.equal(cfg.serve_lock, undefined);
  assert.ok(!fs.existsSync(unitFile(home)));
  assert.ok(!run.calls.some((c) => c.startsWith("systemctl")), run.calls.join("\n"));
  assert.match(io.text(), /seatlink plugin-path/);
});

test("an existing plugin-served config is never switched by init; it says the one command that switches", async () => {
  const home = tmp();
  fs.mkdirSync(path.dirname(cfgFile(home)), { recursive: true });
  fs.writeFileSync(cfgFile(home), JSON.stringify({ mupot_api_url: "https://mupot.mumega.com", mupot_tenant: "mumega", fleets: [{ name: "hand", host: "elsewhere", seats: [] }] }));
  const run = fakeRun(ABSENT);
  const io = makeTestIo();
  assert.equal(await main(["init", "--yes", "--bot", `Helper=${A}`, "--host-id", HOST], { io, ...deps(home, { run }) }), 0, io.text());
  const cfg = JSON.parse(fs.readFileSync(cfgFile(home), "utf8"));
  assert.equal(cfg.serve, undefined, "serving mode unchanged");
  assert.ok(!run.calls.some((c) => c.startsWith("systemctl")));
  assert.match(io.text(), /served by the Orca plugin[\s\S]*disable the seatlink plugin[\s\S]*"serve": "headless"[\s\S]*seatlink service install/);
});

test("init says plainly when the service cannot be installed, keeps the saved config, and exits 1", async () => {
  const home = tmp();
  const run = fakeRun({ "systemctl --user show -p LoadState": { ok: false, code: 1, stderr: "Failed to connect to bus" } });
  const io = makeTestIo();
  assert.equal(await main(["init", "--yes", "--bot", `Helper=${A}`, "--host-id", HOST], { io, ...deps(home, { run }) }), 1);
  assert.ok(fs.existsSync(cfgFile(home)));
  assert.match(io.text(), /✗[\s\S]*What to do:/);
  assert.doesNotMatch(io.text(), /Background service running/);
});

function doctorHome({ serve, unit = false }) {
  const home = tmp();
  fs.mkdirSync(path.dirname(cfgFile(home)), { recursive: true });
  const fleet = { name: "f", host: "guestbox", mode: "live", transport: "channel", auth_mode: "oauth-harness", seats: [{ seat: "helper", mupot_agent_id: A, delivery_kind: "bot", bot_id: BOTS[0].id, bot_name: "Helper", inbox_mode: "attached", enabled: true }] };
  fs.writeFileSync(cfgFile(home), JSON.stringify({ ...(serve ? { serve } : {}), mupot_tenant: "mumega", fleets: [fleet] }));
  if (unit) {
    fs.mkdirSync(path.dirname(unitFile(home)), { recursive: true });
    fs.writeFileSync(unitFile(home), "# seatlink-managed-by: seatlink service install\n");
  }
  return home;
}

test("doctor on a plugin-served host: the switch is disable the plugin, edit the config, install", async () => {
  const home = doctorHome({});
  const io = makeTestIo();
  await main(["doctor", "--offline"], { io, ...deps(home, { run: fakeRun() }) });
  assert.match(io.text(), /Orca plugin serves[\s\S]*disable the seatlink plugin[\s\S]*"serve": "headless"[\s\S]*seatlink service install/);
  assert.doesNotMatch(io.text(), /Two seatlinks/);
});

test("doctor: plugin mode plus a service seatlink installed (running, or stopped but enabled at login) is two wakers", async () => {
  for (const state of ["active", "inactive"]) {
    const home = doctorHome({ unit: true });
    const io = makeTestIo();
    await main(["doctor", "--offline"], { io, ...deps(home, { run: fakeRun({ "systemctl --user is-active": { ok: state === "active", code: state === "active" ? 0 : 3, stdout: `${state}\n` }, "systemctl --user is-enabled": { stdout: "enabled\n" } }) }) });
    assert.match(io.text(), /✗ Two seatlinks could serve this computer: the Orca plugin/, state);
    assert.match(io.text(), /disable the seatlink plugin[\s\S]*seatlink service uninstall/, state);
  }
});

test("doctor: our service plus another seatlink process is two wakers; the advice never stops the last one", async () => {
  const home = doctorHome({ serve: "headless", unit: true });
  const io = makeTestIo();
  await main(["doctor", "--offline"], { io, ...deps(home, { run: fakeRun({ "systemctl --user is-active": { stdout: "active\n" }, "systemctl --user show -p MainPID": { stdout: "777\n" }, pgrep: { stdout: "777\n4242\n" } }) }) });
  assert.match(io.text(), /✗ Two seatlinks could serve this computer[\s\S]*pid 4242/);
  assert.doesNotMatch(io.text(), /Two seatlinks[^\n]*pid 777/, "our own service's pid is not another server");
  assert.match(io.text(), /Don't stop the last one/);
});

test("doctor: a sole hand-managed headless seatlink is fine, not a duplicate and not 'not installed'", async () => {
  const home = doctorHome({ serve: "headless" });
  const io = makeTestIo();
  await main(["doctor", "--offline"], { io, ...deps(home, { run: fakeRun({ pgrep: { stdout: "4242\n" } }) }) });
  assert.match(io.text(), /served by seatlink process is running \(pid 4242\)|served by .*pid 4242.*the only one/);
  assert.doesNotMatch(io.text(), /Two seatlinks|not installed, so nothing wakes/);
});

test("service install refuses in plugin mode (exit 1, nothing written or started); after the user's own edit it installs", async () => {
  const home = doctorHome({});
  const before = fs.readFileSync(cfgFile(home), "utf8");
  const run = fakeRun({ ...ABSENT, "systemctl --user is-active": { stdout: "active\n" } });
  const io = makeTestIo(["y"]);
  assert.equal(await main(["service", "install"], { io, ...deps(home, { run }) }), 1);
  assert.match(io.text(), /two would wake each bot twice[\s\S]*disable the seatlink plugin[\s\S]*"serve": "headless"/);
  assert.equal(fs.readFileSync(cfgFile(home), "utf8"), before);
  assert.ok(!run.calls.some((c) => c.startsWith("systemctl")));
  // The user follows the steps: edits the config, then installs.
  fs.writeFileSync(cfgFile(home), JSON.stringify({ ...JSON.parse(before), serve: "headless", serve_lock: true }));
  const io2 = makeTestIo();
  assert.equal(await main(["service", "install"], { io: io2, ...deps(home, { run }) }), 0, io2.text());
  assert.ok(started(run.calls));
});

test("the other-seatlink scan fails closed when it cannot look", async () => {
  const { findOtherServers } = await import("../lib/setup/service-install.mjs");
  const home = tmp();
  const unreadable = { readdirSync: () => { throw Object.assign(new Error("denied"), { code: "EACCES" }); }, readFileSync: fs.readFileSync, lstatSync: fs.lstatSync };
  assert.match((await findOtherServers({ platform: "linux", home, uid: 1, run: fakeRun(), fsImpl: unreadable })).join(";"), /could not read/);
  assert.match((await findOtherServers({ platform: "linux", home, uid: 1, run: fakeRun({ pgrep: { ok: false, code: "ENOENT" } }) })).join(";"), /could not check for running seatlink processes/);
  assert.deepEqual(await findOtherServers({ platform: "linux", home, uid: 1, run: fakeRun({ pgrep: { ok: false, code: 1 } }) }), [], "no match is a clean answer");
  const units = path.join(home, ".config/systemd/user");
  fs.mkdirSync(units, { recursive: true });
  fs.writeFileSync(path.join(units, "old.service"), "ExecStart=node run-headless.mjs\n");
  assert.match((await findOtherServers({ platform: "linux", home, uid: 1, run: fakeRun({ pgrep: { ok: false, code: 1 }, "systemctl --user is-": { ok: false, code: 1, stdout: "" } }) })).join(";"), /could not check whether old\.service/);
});

test("the Herdr check only counts this user's processes", () => {
  let args;
  herdrSeatlinkRunning({ uid: 1234, exec: (cmd, a) => { args = a; } });
  assert.deepEqual(args.slice(0, 2), ["-u", "1234"]);
});

test("the printed systemd stop check describes a stopped unit (inactive, disabled), not a missing one", () => {
  const sd = uninstallCommands({ platform: "linux" }).join("\n");
  assert.match(sd, /inactive/);
  assert.match(sd, /disabled/);
  assert.doesNotMatch(sd, /could not be found/);
  assert.match(uninstallCommands({ platform: "darwin" }).join("\n"), /could not find the service/);
});

test("npm test removes every temp folder its tests make", () => {
  const parent = tmp();
  const env = { ...process.env, TMPDIR: parent };
  delete env.NODE_TEST_CONTEXT; // run a real, separate `node --test`, not a subtest of this one
  const r = spawnSync(process.execPath, ["scripts/test.mjs", "test/fixtures/tmp-leak.fixture.mjs"], { cwd: ROOT, env, encoding: "utf8" });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^# pass 1$/m, "the fixture really ran");
  assert.deepEqual(fs.readdirSync(parent), [], "nothing left behind");
});
