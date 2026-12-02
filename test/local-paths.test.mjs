// 0.2.0: "herdr_seats_file" and "operator_notify_script" are config keys with neutral defaults.
// A machine set up before 0.2.0 keeps working: with the key unset and an older file present, that
// file is used and ONE deprecation line names the key.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveHerdrSeatsFile, resolveNotifyScript, deliveredMarker, neutralHerdrSeats, neutralNotifyScript, notifyScriptProblem } from "../lib/local-paths.mjs";
import { createSeatlink } from "../lib/service.mjs";

const home = () => fs.mkdtempSync(path.join(os.tmpdir(), "seatlink-paths-"));
const touch = (p, text = "{}") => {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, text);
  return p;
};
const logger = () => {
  const lines = [];
  const log = (l) => lines.push(l);
  log.lines = lines;
  return log;
};
const oldRoster = (h, agent = "someone") => path.join(h, "dev", "agents", agent, "designs", "herdr-event-bus", "plugin", "mupot-seatlink", "bridge", "seats.json");

test("herdr_seats_file set: that file, even when an older one exists; ~/ is expanded; no deprecation", () => {
  const h = home();
  touch(oldRoster(h));
  const log = logger();
  assert.equal(resolveHerdrSeatsFile({ config: { herdr_seats_file: "/etc/herdr/seats.json" }, home: h, log }), "/etc/herdr/seats.json");
  assert.equal(resolveHerdrSeatsFile({ config: { herdr_seats_file: "~/r.json" }, home: h, log }), path.join(h, "r.json"));
  assert.deepEqual(log.lines, []);
});

test("herdr_seats_file unset + the older roster present: it is used, with one line naming the key", () => {
  const h = home();
  const old = touch(oldRoster(h));
  const log = logger();
  assert.equal(resolveHerdrSeatsFile({ config: {}, home: h, log }), old);
  assert.equal(log.lines.length, 1);
  assert.match(log.lines[0], /^deprecated: .*"herdr_seats_file"/);
});

test("herdr_seats_file unset + nothing present: the neutral default", () => {
  const h = home();
  const log = logger();
  assert.equal(resolveHerdrSeatsFile({ config: {}, home: h, log }), neutralHerdrSeats(h));
  assert.deepEqual(log.lines, []);
});

test("herdr roster: the neutral file wins over an older one; the headless runner never falls back; two older ones or a bad key read none", () => {
  const h = home();
  touch(oldRoster(h, "a"));
  assert.equal(resolveHerdrSeatsFile({ config: {}, home: h, legacy: false }), neutralHerdrSeats(h), "runner: neutral path, as before 0.2.0");
  touch(oldRoster(h, "b"));
  const log = logger();
  assert.equal(resolveHerdrSeatsFile({ config: {}, home: h, log }), null, "ambiguous: fail closed");
  assert.match(log.lines[0], /several old Herdr rosters/);
  assert.equal(resolveHerdrSeatsFile({ config: { herdr_seats_file: "relative/x.json" }, home: h, log }), null);
  touch(neutralHerdrSeats(h));
  assert.equal(resolveHerdrSeatsFile({ config: {}, home: h }), neutralHerdrSeats(h));
});

test("operator_notify_script set: that script (~/ expanded), no log", () => {
  const h = home();
  const log = logger();
  assert.equal(resolveNotifyScript({ config: { operator_notify_script: "/opt/ops/alert.sh" }, home: h, log }), "/opt/ops/alert.sh");
  assert.equal(resolveNotifyScript({ config: { operator_notify_script: "~/bin/a.sh" }, home: h, log }), path.join(h, "bin/a.sh"));
  assert.deepEqual(log.lines, []);
});

test("operator_notify_script unset: the neutral default; seatlink never picks some other notify-*.sh it finds", () => {
  const h = home();
  touch(path.join(h, "scripts", "notify-someone.sh"), "#!/bin/sh");
  touch(path.join(h, "scripts", "notify-group.sh"), "#!/bin/sh");
  assert.equal(resolveNotifyScript({ config: {}, home: h }), neutralNotifyScript(h));
  assert.equal(resolveNotifyScript({ config: { operator_notify_script: 7 }, home: h }), null, "a bad key runs nothing");
});

test("a notify script must be this user's own regular file, not writable by others", () => {
  const h = home();
  const ok = touch(path.join(h, "s.sh"), "#!/bin/sh");
  fs.chmodSync(ok, 0o700);
  assert.equal(notifyScriptProblem(ok), null);
  fs.chmodSync(ok, 0o702);
  assert.equal(notifyScriptProblem(ok), "writable by others");
  fs.chmodSync(ok, 0o771);
  assert.equal(notifyScriptProblem(ok), null, "group-writable is fine when the group is the user's own");
  assert.equal(notifyScriptProblem(ok, { gid: 12345678 }), "writable by its group");
  assert.equal(notifyScriptProblem(path.join(h, "none.sh")), "missing");
  assert.equal(notifyScriptProblem(h), "not a regular file");
  assert.equal(notifyScriptProblem(ok, { uid: 12345678 }), "owned by another user");
});

test("the package carries no private file name or fingerprint", () => {
  const src = fs.readFileSync(new URL("../lib/local-paths.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(src, /[0-9a-f]{40,}/, "no hash constant");
  assert.doesNotMatch(src, /notify-[a-z]+\.sh/, "no literal legacy script name");
  assert.doesNotMatch(src, /dev\/agents\/[a-z]/, "no literal agent folder");
});

test("alerts on but no usable notify script: one plain line names the key", () => {
  const h = home();
  const lines = [];
  const config = { operator_notify_script: path.join(h, "missing.sh"), fleets: [] };
  const svc = createSeatlink({ config, orca: {}, log: (l) => lines.push(l), host: "h", herdrRunning: () => false, registry: { lookup: () => null }, env: { MUPOT_SEATLINK_ALERT_NOTIFY: "1" } });
  assert.equal(lines.filter((l) => /alerts are on/.test(l)).length, 1);
  assert.match(lines.find((l) => /alerts are on/.test(l)), /missing.*"operator_notify_script"/);
  svc.stop();
});

test("delivered marker follows the script's own name", () => {
  assert.ok(deliveredMarker("/x/seatlink-notify.sh").test("seatlink-notify: delivered, message_id 3\n"));
  assert.ok(!deliveredMarker("/x/seatlink-notify.sh").test("notify-other: delivered, message_id 3\n"));
  assert.ok(!deliveredMarker("/x/seatlink-notify.sh").test("seatlink-notify: delivered, message_id 0\n"));
});

test("the service reads its Herdr roster from the config key (forced observe for the agents listed there)", () => {
  const h = home();
  const roster = touch(path.join(h, "roster.json"), JSON.stringify({ seats: [{ mupot_agent_id: "u-herdr" }] }));
  const config = { herdr_seats_file: roster, fleets: [{ name: "f", mode: "live", seats: [{ seat: "s1", mupot_agent_id: "u-herdr", delivery_kind: "bot", bot_id: "b1" }, { seat: "s2", mupot_agent_id: "u-free", delivery_kind: "bot", bot_id: "b2" }] }] };
  const svc = createSeatlink({ config, orca: {}, log: () => {}, host: "h", herdrRunning: () => true, registry: { lookup: () => null }, alerter: { alert() {}, clear() {} } });
  assert.deepEqual(svc.status().map((r) => [r.seat, r.mode]), [["s1", "observe"], ["s2", "live"]]);
  svc.stop();
});
