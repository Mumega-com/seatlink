// 0.2.1 scope cut: switching away from the Orca plugin changes nothing automatically; the scan for
// other seatlinks refuses on anything but a positive answer; doctor counts each server once and a
// disabled unit is present but off.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { makeTestIo } from "../lib/setup/io.mjs";
import { main } from "../lib/setup/cli.mjs";
import { findOtherServers, installService, UNIT_NAME } from "../lib/setup/service-install.mjs";
import { runCommand } from "../lib/setup/version.mjs";

const ROOT = path.join(import.meta.dirname, "..");
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "seatlink-cut-"));
const A = "aaaaaaaa-1111-4111-8111-111111111111";
const BOT = "cccccccc-3333-4333-8333-333333333333";
function fakeRun(table = {}) {
  const calls = [];
  const run = async (cmd, args) => {
    const line = [cmd, ...args].join(" ");
    calls.push(line);
    if (args.at(-1) === "--help") return { ok: true, code: 0, stdout: "Usage: orca bot list [--json]", stderr: "" };
    if (args[0] === "bot" && args[1] === "list") return { ok: true, code: 0, stdout: JSON.stringify({ ok: true, result: { bots: [{ id: BOT, name: "Helper", agent: "claude" }] } }), stderr: "" };
    for (const [k, v] of Object.entries(table)) if (line.startsWith(k)) return { ok: true, code: 0, stdout: "", stderr: "", ...v };
    if (cmd === "pgrep") return { ok: false, code: 1, stdout: "", stderr: "" };
    return { ok: true, code: 0, stdout: "", stderr: "" };
  };
  run.calls = calls;
  return run;
}
const cfgFile = (home) => path.join(home, ".config/orca-seatlink/fleets.json");
const unitDir = (home) => path.join(home, ".config/systemd/user");
const deps = (home, over = {}) => ({ home, env: { HOME: home }, siblingConfig: "/nonexistent/x/fleets.json", platform: "linux", uid: process.getuid(), hostName: "guestbox", orcaCli: "/usr/bin/orca", node: "/usr/bin/node", pluginDir: ROOT, stateDir: path.join(home, "state"), fetchImpl: async () => { throw new Error("no network"); }, ...over });
function hostWith({ serve, ownUnit = false, foreignUnit = false } = {}) {
  const home = tmp();
  fs.mkdirSync(path.dirname(cfgFile(home)), { recursive: true });
  const fleet = { name: "f", host: "guestbox", mode: "live", transport: "channel", auth_mode: "oauth-harness", seats: [{ seat: "helper", mupot_agent_id: A, delivery_kind: "bot", bot_id: BOT, bot_name: "Helper", inbox_mode: "attached", enabled: true }] };
  fs.writeFileSync(cfgFile(home), JSON.stringify({ ...(serve ? { serve, serve_lock: true } : {}), mupot_tenant: "mumega", fleets: [fleet] }));
  fs.mkdirSync(unitDir(home), { recursive: true });
  if (ownUnit) fs.writeFileSync(path.join(unitDir(home), UNIT_NAME), "# seatlink-managed-by: seatlink service install\n");
  if (foreignUnit) fs.writeFileSync(path.join(unitDir(home), "hand.service"), "ExecStart=/usr/bin/node /opt/x/run-headless.mjs\n");
  return home;
}

test("plugin mode: service install changes nothing, announces nothing, and prints the exact switch steps", async () => {
  for (const table of [{}, { pgrep: { ok: false, code: "ENOENT" } }]) {
    const home = hostWith({});
    const before = fs.readFileSync(cfgFile(home), "utf8");
    const run = fakeRun({ "systemctl --user show -p LoadState": { stdout: "not-found\n" }, ...table });
    const io = makeTestIo();
    assert.equal(await main(["service", "install"], { io, ...deps(home, { run }) }), 1);
    assert.equal(fs.readFileSync(cfgFile(home), "utf8"), before, "config untouched");
    assert.ok(!fs.existsSync(`${cfgFile(home)}.bak`));
    assert.ok(!run.calls.some((c) => c.startsWith("systemctl")), "no service command");
    assert.match(io.text(), /disable the seatlink plugin[\s\S]*"serve": "headless"[\s\S]*"serve_lock": true[\s\S]*seatlink service install/);
    assert.doesNotMatch(io.text(), /Switched|✓/);
  }
  const home = hostWith({});
  const before = fs.readFileSync(cfgFile(home), "utf8");
  const io = makeTestIo();
  assert.equal(await main(["service", "install", "--switch"], { io, ...deps(home, { run: fakeRun() }) }), 2, "--switch is gone");
  assert.equal(fs.readFileSync(cfgFile(home), "utf8"), before);
});

test("scan: a unit it cannot read, or whose state is not a positive on/off answer, is a refusal, not 'nothing found'", async () => {
  const home = tmp();
  fs.mkdirSync(unitDir(home), { recursive: true });
  const unit = path.join(unitDir(home), "hand.service");
  fs.writeFileSync(unit, "ExecStart=node run-headless.mjs\n");
  const unreadable = { readdirSync: fs.readdirSync, lstatSync: fs.lstatSync, readFileSync: (f, e) => { if (f === unit) throw Object.assign(new Error("denied"), { code: "EACCES" }); return fs.readFileSync(f, e); } };
  assert.match((await findOtherServers({ platform: "linux", home, uid: 1, run: fakeRun(), fsImpl: unreadable })).join(";"), /could not read .*hand\.service/);
  for (const [active, enabled] of [["", "disabled"], ["unknown", "disabled"], ["inactive", ""], ["inactive", "bad"]]) {
    const r = await findOtherServers({ platform: "linux", home, uid: 1, run: fakeRun({ "systemctl --user is-active": { ok: false, code: 3, stdout: active }, "systemctl --user is-enabled": { ok: false, code: 1, stdout: enabled } }) });
    assert.match(r.join(";"), /could not check whether hand\.service/, `${active}/${enabled}`);
  }
  assert.deepEqual(await findOtherServers({ platform: "linux", home, uid: 1, run: fakeRun({ "systemctl --user is-active": { ok: false, code: 3, stdout: "inactive" }, "systemctl --user is-enabled": { ok: false, code: 1, stdout: "disabled" } }) }), [], "positively off");
});

test("scan: a pgrep that times out is a refusal (a timeout never looks like 'no match')", async () => {
  const r = await runCommand(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], { timeoutMs: 100 });
  assert.equal(r.ok, false);
  assert.notEqual(r.code, 1, "a timeout is not exit code 1");
  assert.match((await findOtherServers({ platform: "linux", home: tmp(), uid: 1, run: fakeRun({ pgrep: { ok: false, code: r.code } }) })).join(";"), /could not check for running seatlink processes/);
});

test("install refuses an unknown scan as unknown (not 'another seatlink serves'), exit 1", async () => {
  const home = hostWith({ serve: "headless" });
  const r = await installService({ platform: "linux", home, uid: 1, node: "/usr/bin/node", pluginDir: ROOT, configFile: cfgFile(home), config: { serve: "headless", fleets: [] }, orcaCli: "/usr/bin/orca", run: fakeRun({ "systemctl --user show -p LoadState": { stdout: "not-found\n" }, pgrep: { ok: false, code: "ENOENT" } }) });
  assert.equal(r.code, "scan_unknown");
  assert.match(r.what, /could not check whether another seatlink is running/);
  assert.doesNotMatch(r.what, /already serves/);
  assert.ok(!fs.existsSync(path.join(unitDir(home), UNIT_NAME)));
});

test("doctor: a hand-made unit and its own process are one server, not two", async () => {
  const home = hostWith({ serve: "headless", foreignUnit: true });
  const io = makeTestIo();
  const run = fakeRun({ "systemctl --user is-active hand.service": { stdout: "active\n" }, "systemctl --user is-enabled hand.service": { stdout: "enabled\n" }, "systemctl --user show -p MainPID --value hand.service": { stdout: "4242\n" }, pgrep: { stdout: "4242\n" } });
  await main(["doctor", "--offline"], { io, ...deps(home, { run }) });
  assert.doesNotMatch(io.text(), /Two seatlinks/);
  assert.match(io.text(), /served by .*hand\.service.*the only one/);
});

test("doctor: a disabled, stopped unit seatlink installed is present but off, not a login waker beside the plugin", async () => {
  const home = hostWith({ ownUnit: true });
  const io = makeTestIo();
  await main(["doctor", "--offline"], { io, ...deps(home, { run: fakeRun({ "systemctl --user is-active": { ok: false, code: 3, stdout: "inactive\n" }, "systemctl --user is-enabled": { ok: false, code: 1, stdout: "disabled\n" } }) }) });
  assert.doesNotMatch(io.text(), /Two seatlinks/);
  assert.match(io.text(), /present but off/);
});
