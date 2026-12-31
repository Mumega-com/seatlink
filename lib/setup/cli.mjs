// The `seatlink` command. One table of subcommands; each takes (args, deps) and returns an exit
// code (0 ok, 1 failed, 2 usage). `deps` lets tests swap the terminal, commands and paths.
//
// Room is kept for later subcommands (for example `seatlink pair`, wake-at-connect slice S3):
// add a row to COMMANDS; nothing else here needs to change.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { makeIo } from "./io.mjs";
import { PLUGIN_DIR, SIBLING_CONFIG, ConfigError } from "../config-file.mjs";
import { configLocation, loadConfigOrNull } from "./cli-config.mjs";
import { SWITCH_REFUSAL } from "./switch.mjs";
import { PACKAGE_ROOT, currentVersion, installKind, runCommand } from "./version.mjs";
import { update, versionCheck, postUpdateArgs } from "./update.mjs";
import { installService, uninstallService, serviceStatus, restartService, confirmRunning, lingerNote, serviceKind, serviceFile } from "./service-install.mjs";
import { resolveOrcaCli } from "../orca.mjs";
import { STATE_DIR, thisHost } from "../state.mjs";
import { init, sayServiceState } from "./init.mjs";
import { connect } from "./connect.mjs";
import { doctor } from "./doctor.mjs";

export function defaultDeps(overrides = {}) {
  return {
    io: makeIo(),
    run: runCommand,
    platform: process.platform,
    home: os.homedir(),
    env: process.env,
    uid: process.getuid?.(),
    node: process.execPath,
    pluginDir: PLUGIN_DIR,
    root: PACKAGE_ROOT,
    orcaCli: resolveOrcaCli(),
    siblingConfig: SIBLING_CONFIG, // a checkout's fleets.json; tests point it at a path that does not exist
    stateDir: STATE_DIR,
    fetchImpl: globalThis.fetch,
    ...overrides,
    hostName: overrides.hostName ?? (overrides.env?.ORCA_SEATLINK_HOST || thisHost()),
  };
}

const parse = (args, options) => parseArgs({ args, options, allowPositionals: true, strict: true });

const HELP = `seatlink — wakes your Orca bots when their mupot mail arrives

Usage: seatlink <command>

  connect [flags]          Set up this computer: approve it once in your browser. A bot you add
                           later needs no command (--url, --tenant, --no-open, --no-wait,
                           --plugin, --verify, --json)
  init                     The long way, question by question: to choose which Orca bot is which
  doctor                   Check every bot: Orca, sign-in, approval, grant, stream, last wake
  doctor --self-test BOT   Also check one wake: mail you send reaches Orca as a wake for BOT
  version [--check]        Show this version (--check: and whether a newer one is out)
  update [--check] [--yes] Install the newest release, then restart the service
  update --file X.tgz --sha256 SUM   Install a release file you downloaded (SUM: from its release page)
  service install          Run seatlink in the background, started when you log in
  service uninstall        Print the commands that stop it and remove it from login
  service status           Is the background service running?
  service restart          Restart it (after you edit the config)
  config path              Which config file seatlink reads
  config check             Read the config and say what it serves on this computer
  plugin-path              The folder to add in Orca → Settings → Plugins (optional)
  uninstall                Print how to remove the service, and what else is left
  help                     This text

  --verbose (connect, init, doctor) also shows ids. init --host-id ID, --bot NAME=AGENT_ID: overrides for
  old setups and scripts; not needed.

Get started: https://github.com/Mumega-com/seatlink#readme`;

async function cmdConnect(args, deps) {
  const { values } = parse(args, {
    url: { type: "string" },
    tenant: { type: "string" },
    "no-open": { type: "boolean" },
    "no-wait": { type: "boolean" },
    plugin: { type: "boolean" },
    verify: { type: "boolean" },
    json: { type: "boolean" },
    verbose: { type: "boolean", short: "v" },
  });
  return connect({
    url: values.url,
    tenant: values.tenant,
    noOpen: values["no-open"] === true,
    noWait: values["no-wait"] === true,
    plugin: values.plugin === true,
    verify: values.verify === true,
    json: values.json === true,
    verbose: values.verbose === true,
  }, deps);
}

async function cmdInit(args, deps) {
  const { values } = parse(args, {
    yes: { type: "boolean", short: "y" },
    api: { type: "string" },
    tenant: { type: "string" },
    "host-id": { type: "string" },
    bot: { type: "string", multiple: true },
    "key-file": { type: "string" },
    "no-service": { type: "boolean" },
    verbose: { type: "boolean", short: "v" },
  });
  return init({ yes: values.yes, api: values.api, tenant: values.tenant, hostId: values["host-id"], bots: values.bot, keyFile: values["key-file"], noService: values["no-service"], verbose: values.verbose }, deps);
}

async function cmdDoctor(args, deps) {
  const { values } = parse(args, { offline: { type: "boolean" }, "self-test": { type: "string" }, "token-file": { type: "string" }, timeout: { type: "string" }, verbose: { type: "boolean", short: "v" } });
  return doctor({ offline: values.offline, selfTest: values["self-test"], tokenFile: values["token-file"], timeout: values.timeout, verbose: values.verbose }, deps);
}

async function cmdHelp(_args, { io }) {
  io.say(HELP);
  return 0;
}

async function cmdVersion(args, deps) {
  const { values } = parse(args, { check: { type: "boolean" } });
  const v = currentVersion(deps.pluginDir);
  deps.io.say(`seatlink ${v} (${installKind(deps.root)}: ${deps.root})`);
  if (!values.check) return 0;
  const c = await versionCheck({ fetchImpl: deps.fetchImpl, ...(deps.releasesApi ? { api: deps.releasesApi } : {}), current: v });
  if (!c.ok) {
    deps.io.fail({ what: `Could not check for a newer seatlink (${c.reason}).`, todo: c.todo });
    return 1;
  }
  if (c.behind) deps.io.say(`  A newer seatlink is out: ${c.latest}. Run: seatlink update`);
  else deps.io.ok(`Up to date (latest release: ${c.latest}).`);
  return 0;
}

async function cmdUpdate(args, deps) {
  const { values } = parse(args, { check: { type: "boolean" }, yes: { type: "boolean", short: "y" }, file: { type: "string" }, sha256: { type: "string" } });
  return update({
    io: deps.io,
    check: values.check,
    yes: values.yes,
    file: values.file ?? null,
    run: deps.run,
    fetchImpl: deps.fetchImpl,
    ...(deps.releasesApi ? { api: deps.releasesApi } : {}),
    sha256: values.sha256 ?? null,
    root: deps.root,
    home: deps.home,
    current: currentVersion(deps.pluginDir),
    postUpdate: async (from) => {
      // The files on disk are now the new version: run its own post-update step in a new process.
      // Its lines are shown as they come: it may wait for the old service to end.
      let shown = false;
      let rest = "";
      const onOutput = (chunk) => {
        const lines = (rest + chunk).split("\n");
        rest = lines.pop();
        for (const l of lines.filter(Boolean)) deps.io.say(l);
        shown = true;
      };
      const r = await deps.run(deps.node, postUpdateArgs(from), { timeoutMs: 180_000, onOutput });
      if (!shown) rest = r.stdout + r.stderr;
      for (const l of rest.trimEnd().split("\n").filter(Boolean)) deps.io.say(l);
      return { ok: r.ok, code: r.code };
    },
    // Whether the service runs now: said at the end of an update that reached the service.
    serviceState: () => serviceStatus(deps),
    signals: deps.signals,
  });
}

// Hidden: runs inside the freshly installed version (see update.mjs).
async function cmdPostUpdate(args, deps) {
  const { values } = parse(args, { from: { type: "string" } });
  const { io } = deps;
  const now = currentVersion(deps.pluginDir);
  const c = loadConfigOrNull(deps);
  if (c.error) {
    io.fail({ what: `seatlink ${now} cannot read your config ${c.file}: ${c.error.message}`, todo: c.error.next ?? `Fix the file, or go back: download mupot-seatlink-${values.from}.tgz from the v${values.from} GitHub release and run npm install -g ./mupot-seatlink-${values.from}.tgz`, who: "you" });
    return 1;
  }
  if (c.config) io.ok(`Your config still reads fine (${c.file}).`);
  const st = await serviceStatus(deps);
  if (st.installed && !st.owned) {
    io.note(`${st.file} was not set up by seatlink service install, so it was not restarted. Restart it the way you set it up.`);
    return 0;
  }
  if (!st.installed) {
    io.note("No background service is installed, so nothing was restarted. If Orca loads seatlink as a plugin, reload it in Orca → Settings → Plugins.");
    return 0;
  }
  const r = await installService({ ...deps, configFile: c.file, config: c.config });
  if (!r.ok) {
    io.fail(r);
    // 3: the service was unloaded and could not be started, whatever launchd still shows of it.
    return r.code === "service_not_started" ? 3 : 1;
  }
  io.ok(`Background service reinstalled for seatlink ${now}; the service manager accepted the restart.`);
  const up = await confirmRunning(deps);
  if (!up.running) {
    io.fail({ what: `The background service of seatlink ${now} does not stay running (the service manager says: ${up.detail ?? "unknown"}).`, todo: "Run: seatlink service restart", who: "you" });
    return 3;
  }
  await sayServiceState(io, deps, r.file);
  return 0;
}


const serviceFileFor = (deps) => serviceFile({ platform: deps.platform, home: deps.home });

function sayUninstall(io, r) {
  if (!r.installed) {
    io.ok("No background service set up by seatlink is installed.");
    return;
  }
  io.say("  To stop the background service and remove it, run these yourself (seatlink stops nothing on its own,");
  io.say("  so it never reports a stop the service manager did not confirm):");
  for (const c of r.commands) io.say(`    ${c}`);
}

async function cmdService(args, deps) {
  const [sub, ...rest] = args;
  const { io } = deps;
  if (!serviceKind(deps.platform)) {
    io.fail({ what: `seatlink has no background service for ${deps.platform}.`, todo: "Use macOS or Linux." });
    return 1;
  }
  if (sub === "install") {
    parse(rest, {});
    const c = loadConfigOrNull(deps);
    if (c.error || !c.config) {
      io.fail({ what: c.error ? `Your config ${c.file} cannot be read: ${c.error.message}` : `There is no config yet (${c.file}).`, todo: c.error?.next ?? "Run `seatlink connect` first." });
      return 1;
    }
    const config = c.config;
    if (config.serve !== "headless" && config.serve !== "launchd") {
      // Plugin mode: the Orca plugin may be waking bots right now, and a running plugin only reads
      // the config when Orca activates it again. Seatlink changes nothing here; switching is a
      // few steps the user takes, in order.
      io.fail(SWITCH_REFUSAL(c.file));
      return 1;
    }
    const r = await installService({ ...deps, configFile: c.file, config });
    if (!r.ok) {
      io.fail(r);
      return 1;
    }
    await sayServiceState(io, deps, r.file);
    return 0;
  }
  if (sub === "uninstall") {
    const r = await uninstallService(deps);
    if (!r.ok) {
      io.fail(r);
      return 1;
    }
    sayUninstall(io, r);
    return 0;
  }
  if (sub === "status") {
    const s = await serviceStatus(deps);
    if (!s.installed) io.say("  Background service: not installed. Install it with: seatlink service install");
    else if (!s.owned) io.say(`  Background service: ${s.file} exists but was not set up by seatlink service install; seatlink does not manage it.`);
    else if (s.state === "unknown") io.say(`  Background service: state unknown (${s.detail}) — ${s.file}`);
    else io.say(`  Background service: ${s.running ? `running (pid ${s.pid ?? "?"})` : `not running (${s.detail})`} — ${s.file}`);
    return s.installed && s.running ? 0 : 1;
  }
  if (sub === "restart") {
    const r = await restartService(deps);
    if (r.ok) {
      io.ok("The service manager accepted the restart.");
      await sayServiceState(io, deps, serviceFileFor(deps));
    }
    else if (r.code) io.fail(r);
    else io.fail({ what: `Restart failed: ${r.detail || "no detail"}`, todo: r.todo ?? "Is it installed? Run: seatlink service status" });
    return r.ok ? 0 : 1;
  }
  io.say("Usage: seatlink service install|uninstall|status|restart");
  return 2;
}

async function cmdConfig(args, deps) {
  const [sub] = args;
  const { io } = deps;
  const c = loadConfigOrNull(deps);
  if (sub === "path") {
    io.say(c.file);
    io.note(`source: ${c.source === "env" ? "ORCA_SEATLINK_CONFIG" : c.source === "checkout" ? "fleets.json next to the plugin (a git checkout)" : "your config folder"}${fs.existsSync(c.file) ? "" : " — not created yet (run seatlink connect)"}`);
    return 0;
  }
  if (sub === "check") {
    if (c.error) {
      io.fail({ what: `${c.file} cannot be read: ${c.error.message}`, todo: c.error.next ?? "Fix the file, or run `seatlink connect`." });
      return 1;
    }
    if (!c.config) {
      io.fail({ what: `There is no config yet (${c.file}).`, todo: "Run `seatlink connect`." });
      return 1;
    }
    const { thisHost } = await import("../state.mjs");
    const host = deps.env.ORCA_SEATLINK_HOST || thisHost();
    const mine = c.config.fleets.filter((f) => !f.host || f.host === host);
    const seats = mine.flatMap((f) => (f.seats || []).filter((s) => s.enabled !== false).map((s) => `${s.seat} (${f.mode === "live" ? "live" : "watch only"})`));
    io.ok(`${c.file} reads fine. This computer is "${host}": ${mine.length} fleet(s), ${seats.length} seat(s) on: ${seats.join(", ") || "none"}.`);
    return 0;
  }
  io.say("Usage: seatlink config path|check");
  return 2;
}

async function cmdPluginPath(_args, deps) {
  deps.io.say(deps.pluginDir);
  deps.io.note("Optional. The background service is enough on its own; load the plugin only if you do not run the service (never both).");
  return 0;
}

async function cmdUninstall(_args, deps) {
  const { io } = deps;
  const r = await uninstallService(deps);
  if (!r.ok) {
    io.fail(r);
    return 1;
  }
  sayUninstall(io, r);
  const c = configLocation(deps);
  io.say("");
  io.say("Kept (delete them yourself if you want them gone):");
  io.say(`  config:   ${c.file}`);
  io.say(`  host key: the host_key_file in that config (this computer's private key)`);
  io.say(`  state:    ${deps.env.ORCA_SEATLINK_STATE || path.join(deps.home, ".mupot-bridge/orca-seatlink")}`);
  io.say("");
  // The one-line installer's own folder is one npm does not know about.
  const own = fs.existsSync(path.join(deps.home, ".local/share/seatlink")) && fs.realpathSync(deps.root).startsWith(fs.realpathSync(path.join(deps.home, ".local/share/seatlink")) + path.sep);
  // ~/.local/bin/seatlink is named only when it is the link to that folder: a file of yours stays.
  let link = false;
  try {
    link = fs.readlinkSync(path.join(deps.home, ".local/bin/seatlink")).startsWith(path.join(deps.home, ".local/share/seatlink") + path.sep);
  } catch {
    // not there, or not a link
  }
  io.say(`To remove the program: ${own ? `rm -rf "$HOME/.local/share/seatlink"${link ? ' "$HOME/.local/bin/seatlink"' : ""}` : "npm uninstall -g mupot-seatlink"}`);
  io.say("In mupot, end the waking of your own bots on their pages, and ask an admin to remove this computer's key, so nothing can sign as this computer.");
  return 0;
}

export const COMMANDS = {
  connect: cmdConnect,
  init: cmdInit,
  doctor: cmdDoctor,
  help: cmdHelp,
  "--help": cmdHelp,
  "-h": cmdHelp,
  version: cmdVersion,
  "--version": cmdVersion,
  update: cmdUpdate,
  "_post-update": cmdPostUpdate,
  service: cmdService,
  config: cmdConfig,
  "plugin-path": cmdPluginPath,
  uninstall: cmdUninstall,
};

export async function main(argv, overrides = {}) {
  const deps = defaultDeps(overrides);
  const [cmd = "help", ...args] = argv;
  const fn = COMMANDS[cmd];
  try {
    if (!fn) {
      deps.io.say(`Unknown command: ${cmd}\n`);
      deps.io.say(HELP);
      return 2;
    }
    return await fn(args, deps);
  } catch (e) {
    if (e?.code === "ERR_PARSE_ARGS_UNKNOWN_OPTION" || e?.code === "ERR_PARSE_ARGS_INVALID_OPTION_VALUE" || e?.code === "ERR_PARSE_ARGS_UNEXPECTED_POSITIONAL") {
      deps.io.say(`${e.message}\nRun: seatlink help`);
      return 2;
    }
    if (e instanceof ConfigError) {
      deps.io.fail({ what: e.message, todo: e.next });
      return 1;
    }
    throw e;
  } finally {
    deps.io.close();
  }
}
