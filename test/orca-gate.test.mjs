// The running service and the plugin start nothing with an `orca` that has not answered like Orca.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { makeOrcaGate, ORCA_RETRY_MS } from "../lib/orca-gate.mjs";
import { makeOrca } from "../lib/orca.mjs";
import { listBots } from "../lib/setup/init.mjs";
import { main } from "../lib/setup/cli.mjs";
import { makeTestIo } from "../lib/setup/io.mjs";
import { makeHealthWriter } from "../lib/health.mjs";
import { runCommand } from "../lib/setup/version.mjs";

const posix = { skip: process.platform === "win32" };
const REPO = path.join(import.meta.dirname, "..");
const HOUR = 60 * 60_000;

// Stand-ins that note every command line they are started with, in <folder>/asked.
const NOTE = 'echo "$*" >> "$(dirname "$0")/asked"';
const HELP = "case \"$*\" in *--help*) echo 'Usage: orca bot list [--json]'; exit 0;; esac";
const PROGRAMS = {
  orca: `${NOTE}\n${HELP}\ncase "$*" in bot*) echo '{"ok":true,"result":{"bots":[{"id":"bot_alpha","name":"Alpha"}]}}';; *) echo '{"ok":true,"result":{"message":{"id":"msg_0123456789ab"}}}';; esac`,
  closed: `${NOTE}\n${HELP}\necho '{"ok":false,"error":{"code":"runtime_unavailable","message":"not running"}}'; exit 1`,
  // As the screen reader does: its own help on --help. Any other line in `asked` would have started it.
  reader: `${NOTE}\ncase "$*" in *--help*) echo 'Usage: orca [option...]'; exit 0;; esac\nexit 1`,
};

function machine(kind) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "seatlink-gate-"));
  const dir = path.join(home, "bin");
  fs.mkdirSync(dir);
  const file = path.join(dir, "orca");
  const put = (k) => fs.writeFileSync(file, `#!/bin/sh\n${PROGRAMS[k]}\n`, { mode: 0o755 });
  if (kind) put(kind);
  const asked = () => { try { return fs.readFileSync(path.join(dir, "asked"), "utf8").trim().split("\n"); } catch { return []; } };
  const log = [];
  let clock = 1_000_000;
  const gate = makeOrcaGate({ cli: "orca", env: { PATH: dir }, log: (m) => log.push(m), now: () => clock, run: (c, a, o) => runCommand(c, a, { ...o, timeoutMs: 2_000, env: { PATH: `${dir}:/usr/bin:/bin` } }) });
  const orca = makeOrca({ cli: "orca", exec: gate.exec });
  const bots = () => listBots({ run: gate.run, orcaCli: "orca" });
  const send = () => orca.sendMail({ to: "bot:bot_alpha", type: "handoff", subject: "s", body: "b", from: "mupot-seatlink" });
  return { home, dir, file, put, asked, log, gate, orca, bots, send, pass: (ms) => { clock += ms; } };
}

test("the screen reader is never started by the service, also over an hour", posix, async () => {
  const m = machine("reader");
  for (let t = 0; t < HOUR; t += 20_000) {
    await m.gate.orca();
    assert.equal((await m.bots()).ok, false);
    await assert.rejects(m.send(), (e) => e.code === "runtime_unavailable");
    m.pass(20_000);
  }
  assert.deepEqual([...new Set(m.asked())], ["bot list --help"]);
  assert.equal(m.asked().length, HOUR / ORCA_RETRY_MS, "asked again every few minutes, not at every call");
  assert.deepEqual(m.log, [`the orca on the service's PATH is not Orca: ${m.file}; run \`seatlink service install\` in a terminal inside Orca`]);
  assert.equal(m.gate.problem(), m.log[0]);
});

test("once the orca on the PATH is Orca, it goes on by itself, and is not asked again", posix, async () => {
  const m = machine("reader");
  await assert.rejects(m.send());
  m.put("orca");
  await assert.rejects(m.send(), "not before the next time it asks");
  m.pass(ORCA_RETRY_MS);
  assert.equal((await m.send()).verified, true);
  assert.deepEqual((await m.bots()).bots.map((b) => b.name), ["Alpha"]);
  assert.equal(m.gate.problem(), null);
  assert.match(m.log.at(-1), /Orca answers at .*going on/);
  m.pass(HOUR);
  await m.send();
  assert.equal(m.asked().filter((a) => a.includes("--help")).length, 2);
});

test("an Orca that is closed at the start is no stranger, and is not asked again", posix, async () => {
  const m = machine("closed");
  assert.equal((await m.bots()).reason, "orca_error");
  await assert.rejects(m.send(), (e) => e.code === "runtime_unavailable");
  assert.equal(m.gate.problem(), null);
  assert.deepEqual(m.log, []);
  m.put("orca");
  assert.equal((await m.send()).verified, true);
  assert.equal(m.asked().filter((a) => a.includes("--help")).length, 1);
});

test("calls that arrive together ask once", posix, async () => {
  const m = machine("orca");
  await Promise.all([m.bots(), m.send(), m.gate.orca()]);
  assert.equal(m.asked().filter((a) => a.includes("--help")).length, 1);
});

test("no orca on the service's PATH: nothing is started, one line says so", posix, async () => {
  const m = machine(null);
  await assert.rejects(m.send());
  m.pass(ORCA_RETRY_MS);
  assert.equal((await m.bots()).ok, false);
  assert.deepEqual(m.log, ["there is no orca on the service's PATH; run `seatlink service install` in a terminal inside Orca"]);
  m.put("orca");
  m.pass(ORCA_RETRY_MS);
  assert.equal((await m.send()).verified, true);
});

test("a full path that resolveOrcaCli() found is asked too", posix, async () => {
  const m = machine("reader");
  const gate = makeOrcaGate({ cli: m.file, env: {} });
  assert.equal(await gate.orca(), null);
  assert.match(gate.problem(), /is not Orca/);
  assert.deepEqual(m.asked(), ["bot list --help"]);
});

test("the problem is in the service's status file, also when no seat changed, and goes again", () => {
  const written = [];
  let wrong = null;
  const health = makeHealthWriter({ service: { status: () => [], seats: new Map() }, version: "0.0.0", write: (_f, s) => written.push(s), now: () => 1_000_000, problem: () => wrong });
  health.tick();
  wrong = "the orca on the service's PATH is not Orca: /x/orca; run it";
  health.tick();
  wrong = null;
  health.tick();
  assert.deepEqual(written.map((s) => s.problem), [undefined, "the orca on the service's PATH is not Orca: /x/orca; run it", undefined]);
});

for (const seats of [true, false]) {
  test(`doctor shows what the service says about its orca (${seats ? "bots set up" : "no bot yet"})`, posix, async () => {
    const m = machine("orca");
    const config = path.join(m.home, ".config/orca-seatlink/fleets.json");
    fs.mkdirSync(path.dirname(config), { recursive: true });
    const seat = { seat: "alpha", mupot_agent_id: "11111111-1111-4111-8111-111111111111", delivery_kind: "bot", bot_id: "bot_alpha" };
    fs.writeFileSync(config, JSON.stringify({ config_version: 1, serve: "headless", fleets: [{ name: "f", host: "here", mode: "live", managed_by: "seatlink init", seats: seats ? [seat] : [] }] }));
    const stateDir = path.join(m.home, "state");
    fs.mkdirSync(stateDir);
    fs.writeFileSync(path.join(stateDir, "service-status.json"), JSON.stringify({ at: new Date().toISOString(), seats: [], problem: "the orca on the service's PATH is not Orca: /x/orca; run `seatlink service install` in a terminal inside Orca" }));
    const io = makeTestIo();
    const code = await main(["doctor", "--offline"], { io, home: m.home, env: { HOME: m.home, PATH: m.dir, ORCA_SEATLINK_HOST: "here" }, platform: "linux", uid: 1000, orcaCli: "orca", stateDir, run: async (c, a, o) => (path.basename(c) === "orca" ? runCommand(c, a, o) : { ok: false, code: 1, stdout: "", stderr: "" }), siblingConfig: "/nonexistent/fleets.json" });
    assert.equal(code, 1, io.text());
    assert.match(io.text(), /background service wakes nothing: the orca on the service's PATH is not Orca: \/x\/orca; run `seatlink service install` in a terminal inside Orca/);
  });
}

test("the service and the plugin start orca only through the gate", () => {
  for (const name of ["run-headless.mjs", "main.mjs"]) {
    const source = fs.readFileSync(path.join(REPO, name), "utf8");
    assert.match(source, /makeOrca\(\{ exec: gate\.exec \}\)/, name);
    assert.equal(source.match(/makeOrca\(/g).length, 1, name);
    assert.match(source, /listBots\(\{ run: gate\.run, orcaCli: "orca" \}\)/, name);
    assert.doesNotMatch(source, /run: runCommand, orcaCli/, name);
  }
  const headless = fs.readFileSync(path.join(REPO, "run-headless.mjs"), "utf8");
  assert.match(headless, /cli: resolveOrcaCli\(\{ pathFirst: true \}\)/);
  assert.match(headless, /problem: gate\.problem/);
  assert.match(headless, /void gate\.orca\(\)/);
});

// ── a start the system refuses ───────────────────────────────────────────────────────────────

const busy = () => Object.assign(new Error("spawn ETXTBSY"), { code: "ETXTBSY" });
const HELP_TEXT = "Usage: orca bot list [--json]\n";
// A gate on a file that is there, with the two ways of starting it made by the test.
function refusing(run, exec) {
  const m = machine("orca");
  const log = [];
  let clock = 1_000_000;
  const gate = makeOrcaGate({ cli: "orca", env: { PATH: m.dir }, run, exec, log: (x) => log.push(x), now: () => clock });
  return { ...m, gate, log, pass: (ms) => { clock += ms; } };
}

for (const [name, run] of [
  ["throws", async () => { throw busy(); }],
  ["is refused with a code", async () => ({ ok: false, code: "ETXTBSY", stdout: "", stderr: "" })],
]) {
  test(`the question ${name}: one line, nothing rejects, and it is asked again later`, posix, async () => {
    let answer = run;
    const m = refusing((...a) => answer(...a), () => assert.fail("nothing else may be started"));
    assert.equal(await m.gate.orca(), null);
    assert.deepEqual(m.log, [`orca at ${m.file} could not be started (ETXTBSY); asking again in a few minutes`]);
    assert.equal(m.gate.problem(), m.log[0]);
    assert.equal((await m.gate.run("orca", ["bot", "list", "--json"])).ok, false);
    let calls = 0;
    await new Promise((done) => m.gate.exec("orca", [], {}, () => { calls++; setImmediate(done); }));
    assert.equal(calls, 1);
    answer = async () => ({ ok: true, code: 0, stdout: HELP_TEXT, stderr: "" });
    m.pass(ORCA_RETRY_MS);
    assert.equal(await m.gate.orca(), m.file);
    assert.equal(m.gate.problem(), null);
  });
}

test("a call that throws after Orca answered: the caller gets the error, once", posix, async () => {
  const run = async (_file, args) => {
    if (args.includes("--help")) return { ok: true, code: 0, stdout: HELP_TEXT, stderr: "" };
    throw busy();
  };
  const m = refusing(run, () => { throw busy(); });
  assert.deepEqual(await m.gate.run("orca", ["bot", "list", "--json"]), { ok: false, code: "ETXTBSY", stdout: "", stderr: "" });
  const got = [];
  m.gate.exec("orca", ["orchestration", "send"], {}, (e, stdout, stderr) => got.push([e.code, stdout, stderr]));
  await until(() => got.length);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(got, [["ETXTBSY", "", ""]]);
  await assert.rejects(makeOrca({ cli: "orca", exec: m.gate.exec }).sendMail({ to: "bot:bot_alpha", type: "handoff", subject: "s", body: "b", from: "mupot-seatlink" }), (e) => e.code === "ETXTBSY");
});

async function until(what) {
  for (const end = Date.now() + 2_000; !what() && Date.now() < end; ) await new Promise((r) => setTimeout(r, 10));
}
