// Which `orca` is Orca's: the GNOME screen reader has the same name. And the copy of an old service file.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveOrcaCli } from "../lib/orca.mjs";
import { answersLikeOrca, findOrca, installService, renderSystemdUnit, UNIT_NAME } from "../lib/setup/service-install.mjs";
import { listBots } from "../lib/setup/init.mjs";
import { main } from "../lib/setup/cli.mjs";
import { makeTestIo } from "../lib/setup/io.mjs";
import { currentVersion, runCommand } from "../lib/setup/version.mjs";

const posix = { skip: process.platform === "win32" };
const REPO = path.join(import.meta.dirname, "..");
const BOTS = [{ id: "bot_alpha", name: "Alpha", agent: "claude" }];

// The real program, asked `bot list --help`, byte for byte.
const DESKTOP_HELP = `orca-ide bot list

Usage: orca-ide bot list [--json]

List the bots you can reach, what each is for, and the address that reaches it

Options:
  --help                 Show this help message
  --json                 Emit machine-readable JSON
  --pairing-code <code>  Run against a remote Orca server using an orca://pair?... code
  --environment <selector> Run against a saved paired Orca server (id or name), a WSL host it relays (the \`relayed-wsl:\` selector \`orca-ide host list --include-wsl\` prints), or \`local\` for this machine's own Orca over ORCA_ENVIRONMENT/ORCA_PAIRING_CODE; terminal handles belong to the server that issued them

Notes:
  A bot lives on the computer that runs the command, in ~/.orca/bots/<folder>.
  What each is for is the first paragraph of its SOUL.md. \`orca-ide orchestration send --to bot:<name>\` mails that bot's Chat.
  It also lists paired servers' bots (\`--on <server>\`) and, on a paired server, its connected paired computers with the bots each lets this Orca ask (\`--on-client <computer>\`).
`;
const HELP = `case "$*" in *--help*) printf 'orca bot list\\n\\nUsage: orca bot list [--json]\\n'; exit 0;; esac`;
const READER_HELP = `case "$*" in *--help*) echo 'Usage: orca [option...]'; exit 0;; esac`;
const PROGRAMS = {
  orca: `${HELP}\necho '${JSON.stringify({ ok: true, result: { bots: BOTS } })}'`,
  // What Orca's CLI prints while the app is closed.
  closed: `${HELP}\necho '{"ok":false,"error":{"code":"runtime_unavailable","message":"not running"}}'; exit 1`,
  old: "printf 'Unknown command: bot list\\n\\norca\\n\\nUsage: orca <command> [options]\\n'; exit 1",
  // As the screen reader does: its own help on --help; with words it does not know it starts.
  reader: `${READER_HELP}\necho "The following are not valid: $*"; touch "$0.started"; exec sleep 60`,
  refuses: "echo 'usage: orca [option...]' >&2; exit 2",
  hangs: "exec sleep 60",
};
const started = (dir) => fs.existsSync(path.join(dir, "orca.started"));

function machine() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "seatlink-find-"));
  const config = path.join(home, ".config/orca-seatlink/fleets.json");
  fs.mkdirSync(path.dirname(config), { recursive: true });
  fs.writeFileSync(config, JSON.stringify({ config_version: 1, serve: "headless", serve_lock: true, mupot_api_url: "https://mupot.test", fleets: [] }));
  const unit = path.join(home, ".config/systemd/user", UNIT_NAME);
  const folder = (name, kind) => {
    const dir = path.join(home, name);
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, "orca"), `#!/bin/sh\n${PROGRAMS[kind]}\n`, { mode: 0o755 });
    return dir;
  };
  // The `orca` stand-ins really run; the service manager and pgrep are make-believe.
  const asked = [];
  const run = async (cmd, args, opts) => {
    if (path.basename(cmd) !== "orca") {
      const stdout = args.includes("LoadState") ? (fs.existsSync(unit) ? "loaded\n" : "not-found\n") : args.includes("FragmentPath") ? `${unit}\n` : args.includes("is-active") ? "active\n" : "";
      return { ok: cmd !== "pgrep", code: cmd === "pgrep" ? 1 : 0, stdout, stderr: "" };
    }
    asked.push({ cmd, opts });
    return runCommand(cmd, args, { ...opts, timeoutMs: 1_500 });
  };
  const oldUnit = (orcaDir) => {
    fs.mkdirSync(path.dirname(unit), { recursive: true });
    fs.writeFileSync(unit, renderSystemdUnit({ node: process.execPath, pluginDir: REPO, configFile: config, pathEnv: `${orcaDir}:/usr/bin:/bin` }));
  };
  const install = (PATH, more = {}) => installService({ platform: "linux", home, uid: 1000, node: process.execPath, pluginDir: REPO, configFile: config, config: { serve: "headless", fleets: [] }, orcaCli: "orca", env: { PATH }, run, ...more });
  const cli = async (args, PATH) => {
    const io = makeTestIo();
    const code = await main(args, { io, home, env: { HOME: home, PATH, ORCA_SEATLINK_HOST: "here" }, platform: "linux", uid: 1000, sleep: async () => {}, run, node: process.execPath, pluginDir: REPO, orcaCli: "orca", siblingConfig: "/nonexistent/fleets.json", stateDir: path.join(home, "state"), fetchImpl: async () => { throw new Error("no network in this test"); } });
    return { code, text: io.text() };
  };
  const pathLine = () => /^Environment="PATH=([^:"]*)/m.exec(fs.readFileSync(unit, "utf8"))[1];
  // A config with one bot, so that `doctor` gets as far as asking Orca.
  const oneBot = () => fs.writeFileSync(config, JSON.stringify({ config_version: 1, serve: "headless", serve_lock: true, mupot_api_url: "https://mupot.test", fleets: [{ name: "f", host: "here", mode: "live", seats: [{ seat: "alpha", mupot_agent_id: "11111111-1111-4111-8111-111111111111", delivery_kind: "bot", bot_id: "bot_alpha" }] }] }));
  return { home, unit, folder, run, asked, oldUnit, install, cli, pathLine, oneBot };
}

test("an answer is Orca's when it is the help of its `bot list`, or its list of commands", () => {
  assert.equal(answersLikeOrca("orca bot list\n\nUsage: orca bot list [--json]\n"), true);
  assert.equal(answersLikeOrca("orca\n\nUsage: orca <command> [options]\n"), true);
  for (const other of ["", "Usage: orca [option...]", "usage: orca [option...]", "1.4.0", '{"ok":true}', "Usage: orca-ide [option...]", "Usage: orcaide bot list", "Usage: myorca bot list", "usage: orca-ide bot list"]) assert.equal(answersLikeOrca(other), false, other);
  assert.equal(answersLikeOrca("Usage: orca-dev <command> [options]\n"), true);
  // What the desktop app's command line prints when started without ORCA_CLI_COMMAND (1.4.324).
  assert.equal(answersLikeOrca(DESKTOP_HELP), true);
});

for (const kind of ["reader", "refuses", "hangs"]) {
  const does = { reader: "is the screen reader", refuses: "prints a usage text and fails", hangs: "hangs" }[kind];
  test(`a program that ${does} is passed over for the Orca further down PATH`, posix, async () => {
    const m = machine();
    const other = m.folder("screen reader", kind);
    const real = m.folder("orca bin", "orca");
    const r = await m.install(`${other}:${real}`);
    assert.equal(r.ok, true, r.what);
    assert.equal(m.pathLine(), real);
    assert.equal(started(other), false, "the screen reader was started");
    for (const a of m.asked) assert.ok(a.opts.timeoutMs <= 10_000 && a.opts.killSignal === "SIGKILL", JSON.stringify(a.opts));
  });

  test(`only a program that ${does}: the old service file stays, and it is named`, posix, async () => {
    const m = machine();
    const other = m.folder("screen reader", kind);
    m.oldUnit(path.join(m.home, "gone"));
    const before = fs.readFileSync(m.unit, "utf8");
    const r = await m.install(other);
    assert.equal(r.code, "orca_missing", JSON.stringify(r));
    assert.ok(r.what.includes(`The \`orca\` command was not found`), r.what);
    assert.ok(r.what.includes(`There is another program called orca at ${other}/orca; it is not Orca.`), r.what);
    assert.equal(fs.readFileSync(m.unit, "utf8"), before);
    assert.equal(started(other), false, "the screen reader was started");
  });
}

test("a first installation beside the other program writes no service file", posix, async () => {
  const m = machine();
  const r = await m.install(m.folder("screen reader", "reader"));
  assert.equal(r.code, "orca_missing", JSON.stringify(r));
  assert.match(r.what, /no background service was set up.*it is not Orca/);
  assert.equal(fs.existsSync(m.unit), false);
});

test("an Orca too old for `bot list` is still Orca", posix, async () => {
  const m = machine();
  const old = m.folder("orca bin", "old");
  assert.equal((await m.install(old)).ok, true);
  assert.equal(m.pathLine(), old);
});

test("an Orca that is installed and closed is Orca", posix, async () => {
  const m = machine();
  const closed = m.folder("orca bin", "closed");
  const r = await m.install(closed);
  assert.equal(r.ok, true, r.what);
  assert.equal(m.pathLine(), closed);
});

for (const kind of ["orca", "closed"]) {
  test(`the folder the service file knows comes before the terminal's PATH (${kind})`, posix, async () => {
    const m = machine();
    const known = m.folder("known", kind);
    const terminal = m.folder("terminal", "orca");
    m.oldUnit(known);
    const r = await m.install(terminal);
    assert.equal(r.ok, true, r.what);
    assert.equal(m.pathLine(), known);
  });
}

test("a known folder that no longer answers like Orca gives way to the terminal's PATH", posix, async () => {
  const m = machine();
  const known = m.folder("known", "reader");
  const terminal = m.folder("terminal", "orca");
  m.oldUnit(known);
  const r = await m.install(terminal);
  assert.equal(r.ok, true, r.what);
  assert.equal(m.pathLine(), terminal);
});

test("the place resolveOrcaCli() knows is asked too, not trusted", posix, async () => {
  const m = machine();
  const usual = m.folder("usual", "reader");
  const real = m.folder("orca bin", "orca");
  const found = await findOrca({ orcaCli: path.join(usual, "orca"), env: { PATH: real }, run: m.run, platform: "linux", home: m.home });
  assert.equal(found.orca, path.join(real, "orca"));
  const none = await findOrca({ orcaCli: path.join(usual, "orca"), env: {}, run: m.run, platform: "linux", home: m.home });
  assert.equal(none.orca, null);
  assert.equal(none.other, path.join(usual, "orca"));
});

test("`seatlink update` from a terminal where the other program comes first keeps the bots wakeable", posix, async () => {
  const m = machine();
  const other = m.folder("screen reader", "reader");
  const real = m.folder("orca bin", "orca");
  m.oldUnit(real);
  const r = await m.cli(["_post-update", "--from", "0.2.6"], other);
  assert.equal(r.code, 0, r.text);
  assert.equal(m.pathLine(), real);
});

test("the list of bots comes from Orca, not from the first program called orca", posix, async () => {
  const m = machine();
  const other = m.folder("screen reader", "reader");
  const real = m.folder("orca bin", "orca");
  const listed = await listBots({ run: m.run, orcaCli: "orca", env: { PATH: `${other}:${real}` }, platform: "linux", home: m.home });
  assert.equal(listed.ok, true, JSON.stringify(listed));
  assert.deepEqual(listed.bots.map((b) => b.name), ["Alpha"]);
});

for (const [args, again] of [
  [["connect"], /Run this again in a terminal inside Orca/],
  [["init", "--yes"], /Run `seatlink init` again in a terminal inside Orca/],
  [["doctor", "--offline"], /Run `seatlink doctor` again in a terminal inside Orca/],
]) {
  test(`\`seatlink ${args[0]}\` with only the other program says it is not Orca`, posix, async () => {
    const m = machine();
    const other = m.folder("screen reader", "reader");
    if (args[0] === "doctor") m.oneBot();
    const r = await m.cli(args, other);
    assert.equal(r.code, 1, r.text);
    assert.match(r.text, /orca`? command was not found/);
    assert.ok(r.text.includes(`There is another program called orca at ${other}/orca; it is not Orca.`), r.text);
    assert.match(r.text, again);
    assert.doesNotMatch(r.text, /create a bot/);
    assert.equal(started(other), false, "the screen reader was started");
  });
}

test("the running service takes the orca on its own PATH before the usual places", posix, () => {
  const m = machine();
  const dir = m.folder("orca bin", "orca");
  // As on a computer where one of the usual places holds an `orca` too.
  const exists = () => true;
  assert.equal(resolveOrcaCli({ pathFirst: true, env: { PATH: dir }, exists }), "orca");
  assert.equal(resolveOrcaCli({ env: { PATH: dir }, exists }), "/opt/homebrew/bin/orca");
});

// ── the copy of the old service file ─────────────────────────────────────────────────────────

const COPY = (file) => `${file}.before-${currentVersion()}`;

test("a file changed after a way back is kept too, and the older copy stays", posix, async () => {
  const m = machine();
  const real = m.folder("orca bin", "orca");
  m.oldUnit(real);
  fs.appendFileSync(m.unit, "# first\n");
  const first = fs.readFileSync(m.unit, "utf8");
  assert.equal((await m.install(real)).copy, COPY(m.unit));
  // the way back, then a change of the person's own
  const second = `${first}# second\n`;
  fs.writeFileSync(m.unit, second);
  const io = makeTestIo();
  const r = await m.install(real, { io });
  assert.equal(r.copy, `${COPY(m.unit)}.2`);
  assert.ok(io.text().includes(`${COPY(m.unit)}.2`), io.text());
  assert.equal(fs.readFileSync(COPY(m.unit), "utf8"), first);
  assert.equal(fs.readFileSync(`${COPY(m.unit)}.2`, "utf8"), second);
  // the same text again: the copy that holds it is named, none is added
  fs.writeFileSync(m.unit, second);
  assert.equal((await m.install(real)).copy, `${COPY(m.unit)}.2`);
  assert.equal(fs.existsSync(`${COPY(m.unit)}.3`), false);
});

test("a full disk leaves no half copy and the service file as it was", posix, async () => {
  const m = machine();
  const real = m.folder("orca bin", "orca");
  m.oldUnit(real);
  fs.appendFileSync(m.unit, "# mine\n");
  const before = fs.readFileSync(m.unit, "utf8");
  const full = {
    ...fs,
    writeFileSync: (file, text, opts) => {
      if (!String(file).includes(".before-")) return fs.writeFileSync(file, text, opts);
      fs.writeFileSync(file, String(text).slice(0, 10), opts);
      throw Object.assign(new Error("no space"), { code: "ENOSPC" });
    },
  };
  const r = await m.install(real, { fsImpl: full });
  assert.equal(r.ok, false);
  assert.match(r.what, /could not keep a copy.*ENOSPC.*changed nothing/);
  assert.equal(fs.readFileSync(m.unit, "utf8"), before);
  assert.deepEqual(fs.readdirSync(path.dirname(m.unit)), [UNIT_NAME]);
});

test("a link at the copy's name is left alone, and the copy gets the next number", posix, async () => {
  const m = machine();
  const real = m.folder("orca bin", "orca");
  m.oldUnit(real);
  const before = fs.readFileSync(m.unit, "utf8");
  const elsewhere = path.join(m.home, "elsewhere");
  fs.symlinkSync(elsewhere, COPY(m.unit));
  const r = await m.install(real);
  assert.equal(r.ok, true, r.what);
  if (r.copy) assert.equal(fs.readFileSync(r.copy, "utf8"), before);
  assert.equal(fs.existsSync(elsewhere), false);
  assert.equal(fs.lstatSync(COPY(m.unit)).isSymbolicLink(), true);
});
