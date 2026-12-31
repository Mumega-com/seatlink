// A Mac's service in every state, against every command that touches it. The `launchctl` here has a
// memory: the job is loaded, stopping for n seconds, or gone, and while it is stopping a bootstrap is
// refused with error 5, as launchd does. npm keeps the installed version. Time is pretended.
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { main } from "../lib/setup/cli.mjs";
import { makeTestIo } from "../lib/setup/io.mjs";
import { renderLaunchdPlist, LAUNCHD_LABEL } from "../lib/setup/service-install.mjs";

const OLD = "0.9.0";
const NEW = "0.9.1";
const bad = (code, stderr) => ({ ok: false, code, stdout: "", stderr });
const good = (stdout = "") => ({ ok: true, code: 0, stdout, stderr: "" });
const NOT_FOUND = () => bad(113, `Bad request.\nCould not find service "${LAUNCHD_LABEL}" in domain for user gui: 501\n`);
const EIO = () => bad(5, "Bootstrap failed: 5: Input/output error\n");

// stops: seconds the old job takes to end after bootout. refusals: bootstraps refused although nothing
// is in the way. loaded / file: the state at the start. crashes: versions that end at once.
// ctrlC: how many times Ctrl-C is pressed at the first pause.
function mac({ stops = 0, refusals = 0, refuseWith = EIO, loaded = true, file = true, crashes = [], ctrlC = 0, npm = {}, fleets = [] } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "seatlink-mac-"));
  const root = path.join(home, "prefix/lib/node_modules/mupot-seatlink");
  const plist = path.join(home, "Library/LaunchAgents", `${LAUNCHD_LABEL}.plist`);
  const config = path.join(home, ".config/orca-seatlink/fleets.json");
  const setVersion = (v) => {
    fs.mkdirSync(root, { recursive: true });
    for (const f of ["package.json", "orca-plugin.json"]) fs.writeFileSync(path.join(root, f), JSON.stringify({ name: "mupot-seatlink", version: v }));
  };
  const installed = () => JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).version;
  setVersion(OLD);
  fs.mkdirSync(path.dirname(config), { recursive: true });
  fs.writeFileSync(config, JSON.stringify({ config_version: 1, serve: "headless", serve_lock: true, fleets }));
  if (file) {
    fs.mkdirSync(path.dirname(plist), { recursive: true });
    fs.writeFileSync(plist, renderLaunchdPlist({ node: "/usr/bin/node", pluginDir: root, home, configFile: config, pathEnv: "/usr/bin:/bin" }));
  }
  const m = { home, plist, t: 0, job: loaded ? { version: OLD, pid: 100, endsAt: null } : null, calls: [], waited: 0, refusals, signals: new EventEmitter(), stopped: false };
  let pid = 100;
  const job = () => {
    if (m.job?.endsAt !== null && m.job?.endsAt <= m.t) m.job = null;
    return m.job;
  };
  // What serves at the end, once anything still stopping has ended.
  m.runs = () => (m.job && m.job.endsAt === null && !crashes.includes(m.job.version) ? m.job.version : null);
  const load = () => (m.job = { version: installed(), pid: ++pid, endsAt: null });
  const launchctl = ([verb]) => {
    const j = job();
    if (verb === "print") {
      if (!j) return NOT_FOUND();
      const up = !crashes.includes(j.version);
      return good(`gui/501/${LAUNCHD_LABEL} = {\n\tpath = ${plist}\n\tstate = ${up ? "running" : "spawn scheduled"}\n${up ? `\tpid = ${j.pid}\n` : ""}}\n`);
    }
    if (verb === "bootout") {
      if (!j) return bad(3, "Boot-out failed: 3: No such process\n");
      if (j.endsAt !== null) return bad(37, "Boot-out failed: 37: Operation already in progress\n");
      j.endsAt = m.t + stops * 1000;
      return good();
    }
    if (verb === "bootstrap") {
      if (j) return EIO();
      if (m.refusals > 0) {
        m.refusals--;
        return refuseWith();
      }
      load();
      return good();
    }
    assert.equal(verb, "kickstart");
    if (!j) return NOT_FOUND();
    if (j.endsAt !== null) return bad(37, "Operation already in progress\n");
    load();
    return good();
  };
  const deps = (io) => ({
    io, home, env: { HOME: home }, platform: "darwin", uid: 501, root, pluginDir: root, node: "/usr/bin/node", orcaCli: "/usr/bin/orca", siblingConfig: "/nonexistent/fleets.json", signals: m.signals,
    hostName: "scratch",
    sleep: async (ms) => {
      m.t += ms;
      m.waited += ms;
      // Ctrl-C reaches whoever listens for it; nobody listening would mean the process just ends.
      for (let i = 0; i < ctrlC && !m.pressed; i++) {
        assert.ok(m.signals.listenerCount("SIGINT"), "Ctrl-C while waiting would end the command");
        m.signals.emit("SIGINT");
      }
      m.pressed ||= ctrlC > 0;
    },
    exit: () => {
      m.stopped = true;
      throw new Error("stopped by Ctrl-C");
    },
    run,
  });
  const run = async (cmd, args, opts) => {
    m.calls.push([path.basename(cmd), ...args].join(" "));
    if (cmd === "launchctl") return launchctl(args);
    if (cmd === "pgrep") return bad(1, "");
    if (cmd === "tar") return good(JSON.stringify({ name: "mupot-seatlink", version: fs.readFileSync(args[1], "utf8") }));
    if (cmd === "npm" && args[0] === "root") return good(path.dirname(root));
    if (cmd === "npm" && args[0] === "pack") {
      if (npm.pack === false) return bad(1, "npm error\n");
      fs.writeFileSync(path.join(args.at(-1), `mupot-seatlink-${installed()}.tgz`), installed());
      return good();
    }
    if (cmd === "npm" && args[0] === "install") {
      if (npm.wayBack === false && args.at(-1).includes("seatlink-back-")) return bad(1, "npm error\n");
      setVersion(fs.readFileSync(args.at(-1), "utf8"));
      return good();
    }
    if (cmd === "/usr/bin/node") {
      assert.ok(m.signals.listenerCount("SIGINT"), "Ctrl-C here would end the update before it can put the old version back");
      const io = makeTestIo();
      let code;
      try {
        code = await main(args.slice(1), deps(io));
      } catch (e) {
        if (!m.stopped) throw e;
        code = 130;
      }
      if (m.stopped) code = 130;
      opts?.onOutput?.(`${io.text()}\n`);
      return { ok: code === 0, code, stdout: `${io.text()}\n`, stderr: "" };
    }
    return good(args.includes("--help") ? "Usage: orca bot list [--json]" : "");
  };
  const tgz = path.join(home, `mupot-seatlink-${NEW}.tgz`);
  fs.writeFileSync(tgz, NEW);
  const ARGS = {
    install: ["service", "install"],
    update: ["update", "--yes", "--file", tgz, "--sha256", crypto.createHash("sha256").update(NEW).digest("hex")],
    restart: ["service", "restart"],
    uninstall: ["service", "uninstall"],
    doctor: ["doctor", "--offline"],
  };
  m.command = async (name) => {
    const io = makeTestIo();
    let code;
    try {
      code = await main(ARGS[name], deps(io));
    } catch (e) {
      if (!m.stopped) throw e;
      code = 130;
    }
    job();
    return { code, text: io.text(), last: io.text().trimEnd().split("\n").at(-1) };
  };
  m.installed = installed;
  return m;
}

const RUN_RESTART = /What to do: Run: seatlink service restart/;
const WOKEN = /is running: bots are being woken\./;
const BACK_WOKEN = /did not work; seatlink 0\.9\.0 is installed\. The background service is running: bots are being woken\./;
const NOT_WOKEN = /did not work; seatlink 0\.9\.0 is installed\. The background service is not running: NO bot is being woken now\./;
const UNINSTALL = /must say it could not find the service/;

// state → command → [exit code, version that serves at the end, what must be said]
const TABLE = {
  "loaded, stops at once": [{ stops: 0 }, { install: [0, OLD, /running/], update: [0, NEW, WOKEN], restart: [0, OLD, /accepted the restart/], uninstall: [0, OLD, UNINSTALL] }],
  "loaded, takes 1 s to stop": [{ stops: 1 }, { install: [0, OLD, /running/], update: [0, NEW, WOKEN], restart: [0, OLD, /accepted the restart/], uninstall: [0, OLD, UNINSTALL] }],
  "loaded, takes 5 s to stop": [{ stops: 5 }, { install: [0, OLD, /Waiting for the old background service to end/], update: [0, NEW, WOKEN], restart: [0, OLD, /accepted the restart/], uninstall: [0, OLD, UNINSTALL] }],
  "loaded, takes 40 s to stop": [{ stops: 40 }, { install: [1, null, /no bot is being woken[\s\S]*seatlink service restart/], update: [1, OLD, BACK_WOKEN], restart: [0, OLD, /accepted the restart/], uninstall: [0, OLD, UNINSTALL] }],
  "not loaded": [{ loaded: false }, { install: [0, OLD, /running/], update: [0, NEW, WOKEN], restart: [0, OLD, /accepted the restart/], uninstall: [0, null, UNINSTALL] }],
  "service file missing": [{ loaded: false, file: false }, { install: [0, OLD, /running/], update: [0, null, /No background service is installed, so nothing was restarted/], restart: [1, null, /What to do: Run: seatlink service install/], uninstall: [0, null, /No background service set up by seatlink is installed/] }],
  "bootstrap refused for ever": [{ refusals: Infinity, loaded: false }, { install: [1, null, RUN_RESTART], update: [1, null, NOT_WOKEN], restart: [1, null, RUN_RESTART], uninstall: [0, null, UNINSTALL] }],
  "bootstrap refused twice, then fine": [{ refusals: 2 }, { install: [0, OLD, /running/], update: [0, NEW, WOKEN], restart: [0, OLD, /accepted the restart/], uninstall: [0, OLD, UNINSTALL] }],
  "Ctrl-C once while it waits": [{ stops: 5, ctrlC: 1 }, { install: [0, OLD, /Press Ctrl-C again to stop anyway/], update: [0, NEW, WOKEN], restart: [0, OLD, /accepted the restart/], uninstall: [0, OLD, UNINSTALL] }],
  "Ctrl-C twice while it waits": [{ stops: 5, ctrlC: 2 }, { install: [130, null, /Run: seatlink service restart/], update: [1, null, /You stopped the update before the background service was started; seatlink 0\.9\.1 is installed\. The background service is not running: NO bot/], restart: [0, OLD, /accepted the restart/], uninstall: [0, OLD, UNINSTALL] }],
  "the new version ends at once": [{ crashes: [NEW] }, { update: [1, OLD, BACK_WOKEN] }],
};

for (const [state, [setup, commands]] of Object.entries(TABLE)) {
  for (const [command, [code, serves, says]] of Object.entries(commands)) {
    test(`${state}: ${command}`, async () => {
      const m = mac(setup);
      const r = await m.command(command);
      assert.equal(r.code, code, r.text);
      assert.equal(m.runs(), serves, `${r.text}\n${m.calls.join("\n")}`);
      assert.match(r.text, says);
      if (command === "update" && code) assert.doesNotMatch(r.last + r.text.split("did not work")[1], /updated|is running: bots are being woken\.$/i);
    });
  }
}

test("waiting ends after half a minute, with one line that says it waits", async () => {
  for (const [setup, max] of [[{ stops: 40 }, 30_000], [{ refusals: Infinity, loaded: false }, 30_000], [{ stops: 5 }, 8_000]]) {
    const m = mac(setup);
    const r = await m.command("install");
    assert.ok(m.waited <= max, `waited ${m.waited}`);
    assert.equal(r.text.split("Waiting for the old background service").length - 1, 1, r.text);
  }
});

test("a refusal that does not pass is told at once", async () => {
  const m = mac({ loaded: false, refusals: Infinity, refuseWith: () => bad(119, "Bootstrap failed: 119: Service is disabled\n") });
  const r = await m.command("install");
  assert.equal(r.code, 1, r.text);
  assert.equal(m.waited, 0);
  assert.equal(m.calls.filter((c) => c.startsWith("launchctl bootstrap")).length, 1);
  assert.match(r.text, /Service is disabled/);
});

test("after a start that failed, the one command the last lines name brings the service back", async () => {
  const m = mac({ refusals: 20, loaded: false });
  const first = await m.command("update");
  assert.equal(first.code, 1, first.text);
  m.refusals = 0;
  const r = await m.command("restart");
  assert.equal(r.code, 0, r.text);
  assert.equal(m.runs(), OLD);
});

test("doctor, the service not loaded: its advice is the command that loads it", async () => {
  const m = mac({ loaded: false, fleets: [{ name: "Alpha", mupot_url: "https://mupot.invalid", host: "scratch", mode: "live", seats: [{ name: "Alpha", agent_id: "11111111-2222-3333-4444-555555555555", orca: "Alpha" }] }] });
  const r = await m.command("doctor");
  assert.match(r.text, /The background service is installed but not running[\s\S]*What to do: Run: seatlink service restart\./);
  assert.equal((await m.command("restart")).code, 0);
  assert.equal(m.runs(), OLD);
});

test("restart loads a loaded job anew when kickstart is refused", async () => {
  const m = mac({ stops: 3 });
  m.job.endsAt = 3_000; // booted out a moment ago, still ending
  const r = await m.command("restart");
  assert.equal(r.code, 0, r.text);
  assert.equal(m.runs(), OLD);
});

test("no copy of the old version, or npm cannot put it back: the last lines still say the truth", async () => {
  const none = mac({ refusals: Infinity, loaded: false, npm: { pack: false } });
  const a = await none.command("update");
  assert.equal(a.code, 1, a.text);
  assert.match(a.text, /No copy of 0\.9\.0 could be made before the update, so it cannot be put back\./);
  assert.match(a.text, /seatlink 0\.9\.1 is installed\. The background service is not running: NO bot/);
  const stuck = mac({ refusals: Infinity, loaded: false, npm: { wayBack: false } });
  const b = await stuck.command("update");
  assert.equal(b.code, 1, b.text);
  const kept = /npm could not put 0\.9\.0 back\. Its package is kept at (\S+\.tgz)\./.exec(b.text)?.[1];
  assert.ok(kept && fs.existsSync(kept), b.text);
  assert.match(b.text, /seatlink 0\.9\.1 is installed\. The background service is not running: NO bot/);
});

test("no bootstrap is tried while the old service is still there", async () => {
  const m = mac({ stops: 5 });
  assert.equal((await m.command("install")).code, 0);
  assert.equal(m.calls.filter((c) => c.startsWith("launchctl bootstrap")).length, 1, m.calls.join("\n"));
});

test("an old service that never ends still prints as running: the last lines say that no bot is woken", async () => {
  const m = mac({ stops: 600 });
  const r = await m.command("update");
  assert.equal(r.code, 1, r.text);
  assert.match(r.text, NOT_WOKEN);
});
