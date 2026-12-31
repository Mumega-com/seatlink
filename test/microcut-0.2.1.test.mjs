// 0.2.1 micro-cut: a manager answer counts only from a clean run with its documented exit code.
// Any exec error or timeout is unknown, whatever partial output it printed.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { makeTestIo } from "../lib/setup/io.mjs";
import { main } from "../lib/setup/cli.mjs";
import { findOtherServers, managerView, serviceStatus, UNIT_NAME } from "../lib/setup/service-install.mjs";

const ROOT = path.join(import.meta.dirname, "..");
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "seatlink-micro-"));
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
// Clean answers, with systemctl's documented exit codes.
const ACTIVE_OFF = { ok: false, code: 3, stdout: "inactive\n" };
const ENABLED_OFF = { ok: false, code: 1, stdout: "disabled\n" };
const TIMEOUT = (stdout) => ({ ok: false, code: "ETIMEDOUT", stdout });

function unitHome() {
  const home = tmp();
  fs.mkdirSync(path.join(home, ".config/systemd/user"), { recursive: true });
  fs.writeFileSync(path.join(home, ".config/systemd/user/hand.service"), "ExecStart=node run-headless.mjs\n");
  return home;
}

test("scan: 'off' only from clean runs with the documented exit codes; any error or timeout is unknown, with its provenance", async () => {
  const home = unitHome();
  const off = await findOtherServers({ platform: "linux", home, uid: 1, run: fakeRun({ "systemctl --user is-active": ACTIVE_OFF, "systemctl --user is-enabled": ENABLED_OFF }) });
  assert.deepEqual(off, [], "clean inactive (3) + disabled (1) is off");
  const cases = [
    [TIMEOUT("inactive\n"), ENABLED_OFF],
    [ACTIVE_OFF, TIMEOUT("disabled\n")],
    [{ ok: false, code: "ENOENT", stdout: "inactive\n" }, ENABLED_OFF],
    [{ ok: true, code: 0, stdout: "inactive\n" }, ENABLED_OFF], // 'inactive' with exit 0 is not systemctl's answer
    [ACTIVE_OFF, { ok: true, code: 0, stdout: "disabled\n" }],
  ];
  for (const [ia, ie] of cases) {
    const r = await findOtherServers({ platform: "linux", home, uid: 1, run: fakeRun({ "systemctl --user is-active": ia, "systemctl --user is-enabled": ie }) });
    assert.match(r.join(";"), /could not check whether hand\.service/, JSON.stringify([ia, ie]));
    assert.match(r.join(";"), new RegExp(`exit ${ia.code}|exit ${ie.code}`), "keeps where the answer came from");
  }
});

test("launchd: only a clean 'Could not find service' answer means not loaded", async () => {
  const absent = await managerView({ platform: "darwin", uid: 501, file: "/x.plist", run: fakeRun({ "launchctl print": { ok: false, code: 113, stderr: 'Could not find service "x" in domain' } }) });
  assert.equal(absent.state, "absent");
  const timedOut = await managerView({ platform: "darwin", uid: 501, file: "/x.plist", run: fakeRun({ "launchctl print": { ok: false, code: "ETIMEDOUT", stderr: 'Could not find service "x"' } }) });
  assert.equal(timedOut.state, "unknown");
});

test("status: an owned unit's state is unknown unless the manager answered cleanly", async () => {
  const home = tmp();
  const dir = path.join(home, ".config/systemd/user");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, UNIT_NAME), "# seatlink-managed-by: seatlink service install\n");
  const st = (ia, ie) => serviceStatus({ platform: "linux", home, uid: 1, run: fakeRun({ "systemctl --user is-active": ia, "systemctl --user is-enabled": ie }) });
  assert.deepEqual(await st({ ok: true, code: 0, stdout: "active\n" }, { ok: true, code: 0, stdout: "enabled\n" }).then((s) => [s.state, s.enabled]), ["running", true]);
  assert.deepEqual(await st(ACTIVE_OFF, ENABLED_OFF).then((s) => [s.state, s.enabled]), ["stopped", false]);
  assert.deepEqual(await st(ACTIVE_OFF, { ok: true, code: 0, stdout: "enabled\n" }).then((s) => [s.state, s.enabled]), ["stopped", true]);
  for (const [ia, ie] of [[{ ok: false, code: 3, stdout: "activating\n" }, ENABLED_OFF], [TIMEOUT("inactive\n"), ENABLED_OFF], [ACTIVE_OFF, TIMEOUT("disabled\n")]]) {
    const s = await st(ia, ie);
    assert.ok(s.state === "unknown" || s.enabled === null, JSON.stringify(s));
    assert.equal(s.running, false);
  }
});

function pluginHost(ia, ie) {
  const home = tmp();
  const cfg = path.join(home, ".config/orca-seatlink/fleets.json");
  fs.mkdirSync(path.dirname(cfg), { recursive: true });
  fs.writeFileSync(cfg, JSON.stringify({ mupot_tenant: "mumega", fleets: [{ name: "f", host: "guestbox", mode: "live", transport: "channel", auth_mode: "oauth-harness", seats: [{ seat: "helper", mupot_agent_id: A, delivery_kind: "bot", bot_id: BOT, bot_name: "Helper", inbox_mode: "attached", enabled: true }] }] }));
  const dir = path.join(home, ".config/systemd/user");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, UNIT_NAME), "# seatlink-managed-by: seatlink service install\n");
  return { home, run: fakeRun({ "systemctl --user is-active": ia, "systemctl --user is-enabled": ie }) };
}
const deps = (home, run) => ({ home, env: { HOME: home }, siblingConfig: "/nonexistent/x/fleets.json", platform: "linux", uid: process.getuid(), hostName: "guestbox", orcaCli: "/usr/bin/orca", node: "/usr/bin/node", pluginDir: ROOT, stateDir: path.join(home, "state"), fetchImpl: async () => { throw new Error("no network"); }, run });

test("doctor: an owned unit in an activating or unreadable state is reported as unknown, never off or 'starts at login'", async () => {
  for (const [ia, ie] of [[{ ok: false, code: 3, stdout: "activating\n" }, ENABLED_OFF], [TIMEOUT("inactive\n"), ENABLED_OFF], [ACTIVE_OFF, TIMEOUT("disabled\n")]]) {
    const { home, run } = pluginHost(ia, ie);
    const io = makeTestIo();
    await main(["doctor", "--offline"], { io, ...deps(home, run) });
    const out = io.text();
    assert.match(out, /✗ .*state is unknown/, JSON.stringify([ia, ie]));
    assert.doesNotMatch(out, /present but off|starts at login/, JSON.stringify([ia, ie]));
  }
});
