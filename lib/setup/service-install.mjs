// `seatlink service install|uninstall|status|restart`: run run-headless.mjs in the background,
// started at login. macOS: a per-user LaunchAgent (launchd/com.mumega.mupot-seatlink.plist).
// Linux: a systemd --user unit (systemd/mupot-seatlink.service).
//
// Exactly one seatlink server per machine (see launchd/README.md). Before installing, this looks
// for any OTHER seatlink server — a hand-made unit or LaunchAgent that runs run-headless.mjs (for
// example a hand-written orca-seatlink.service), or a running run-headless.mjs process — and refuses
// while one exists. It never stops, edits or replaces anything it did not install itself.
//
// The rendered files hold no secret: only absolute paths. The host key is read at call time.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PLUGIN_DIR } from "../config-file.mjs";
import { currentVersion, runCommand } from "./version.mjs";

export const UNIT_NAME = "mupot-seatlink.service";
// Written into every file `seatlink service install` renders. A file at the canonical path WITHOUT
// it (a hand-made unit, or the LaunchAgent rendered by hand from launchd/README.md) belongs to
// someone else: install refuses to overwrite it, and restart/uninstall refuse to touch it.
export const OWNER_MARKER = "seatlink-managed-by: seatlink service install";
export const LAUNCHD_LABEL = "com.mumega.mupot-seatlink";

export function serviceKind(platform = process.platform) {
  if (platform === "darwin") return "launchd";
  if (platform === "linux") return "systemd";
  return null;
}

export function serviceFile({ platform = process.platform, home = os.homedir() } = {}) {
  const kind = serviceKind(platform);
  if (kind === "launchd") return path.join(home, "Library/LaunchAgents", `${LAUNCHD_LABEL}.plist`);
  if (kind === "systemd") return path.join(home, ".config/systemd/user", UNIT_NAME);
  return null;
}

// systemd and launchd expand nothing in our values, but systemd treats `%` as a specifier and
// `$` as a variable, and quotes/backslashes/newlines would break the quoting. Refuse rather than
// render a unit that means something else.
const UNSAFE_PATH = /["\\\n\r$`]/;
export function checkPaths(paths) {
  for (const [name, p] of Object.entries(paths)) {
    if (typeof p !== "string" || !p) return `${name} is empty`;
    if (UNSAFE_PATH.test(p)) return `${name} contains a character a service file cannot hold safely: ${JSON.stringify(p)}`;
  }
  return null;
}

const systemdEscape = (s) => s.replace(/%/g, "%%");
const xmlEscape = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
// `%%` is a percent sign and `%h` the home folder. The other `%` words are not read: see unreadWord.
const systemdRead = (s, home) => s.replace(/%([%h])/g, (_, c) => (c === "h" ? home : "%"));
const unreadWord = (s) => /%./.exec(s.replace(/%[%h]/g, ""))?.[0] ?? null;
const xmlUnescape = (s) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

// ── reading a service file that is there already ─────────────────────────────

const noComments = (xml) => xml.replace(/<!--[\s\S]*?-->/g, "");

// The top-level <key> and value pairs of a property list, as written.
function plistEntries(xml) {
  const body = noComments(xml);
  const out = new Map();
  let depth = 0;
  let key = null;
  for (const m of body.matchAll(/<(\/?)(dict|array|key|string|integer|real|true|false|date|data)\s*(\/?)>/g)) {
    const [tag, close, name, empty] = m;
    if (depth === 1 && name === "key") {
      if (close) key.name = xmlUnescape(body.slice(key.from + "<key>".length, m.index));
      else key = { from: m.index };
      continue;
    }
    if (!empty) depth += close ? -1 : 1;
    if (depth === 1 && key && (close || empty)) {
      out.set(key.name, body.slice(key.from, m.index + tag.length));
      key = null;
    }
  }
  return out;
}

/** The run-headless.mjs a service file starts, or null. */
export function serviceProgram(text, home = os.homedir()) {
  if (text.includes("<plist")) {
    const m = /<string>([^<]*run-headless\.mjs)<\/string>/.exec(noComments(text));
    return m ? xmlUnescape(m[1]) : null;
  }
  const exec = unitLines(text).find(([, line]) => line.startsWith("ExecStart="))?.[1] ?? "";
  const m = /"([^"]*run-headless\.mjs)"/.exec(exec) ?? /(\S*run-headless\.mjs)/.exec(exec);
  return m ? systemdRead(m[1], home) : null;
}

// A systemd unit as [section, line] pairs, without comments, with continued lines joined and no blanks
// around the first "=", which systemd allows there.
function unitLines(text) {
  const out = [];
  let section = "";
  for (const raw of text.replace(/\\\n\s*/g, " ").split("\n")) {
    const line = raw.trim().replace(/^([^=]*?)\s*=\s*/, "$1=");
    if (!line || line.startsWith("#") || line.startsWith(";")) continue;
    if (/^\[.*\]$/.test(line)) section = line;
    else out.push([section, line]);
  }
  return out;
}

// What one word of a unit line says: only the quotes that quote are taken away (in double quotes an
// apostrophe is a letter, and the other way round), and \" and \\ stand for the second character.
function unquote(word) {
  let out = "";
  let quote = null;
  for (let i = 0; i < word.length; i++) {
    const c = word[i];
    if (c === "\\" && (word[i + 1] === '"' || word[i + 1] === "\\")) out += word[++i];
    else if (c === quote) quote = null;
    else if (!quote && (c === '"' || c === "'")) quote = c;
    else out += c;
  }
  return out;
}

// The assignments on an Environment= line: as written, and what they say.
const assignments = (line) =>
  (line.slice(line.indexOf("=") + 1).match(/(?:\\.|[^\s"'\\]|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')+/g) ?? []).map((raw) => {
    const plain = unquote(raw);
    const at = plain.indexOf("=");
    return { raw, name: plain.slice(0, at), value: plain.slice(at + 1) };
  });

const plistEnv = (text) => {
  const dict = /<key>EnvironmentVariables<\/key>\s*<dict>([\s\S]*?)<\/dict>/.exec(noComments(text))?.[1] ?? "";
  return [...dict.matchAll(/<key>([^<]*)<\/key>\s*<string>([^<]*)<\/string>/g)].map((m) => ({ raw: m[0], name: xmlUnescape(m[1]), value: m[2] }));
};

// What our own service file (and, on Linux, its drop-ins) says about one variable; the last word
// wins, as it does for the service. As written, `%` words and all. Null without a service of ours, or when it says nothing.
function serviceVar(name, { platform = process.platform, home = os.homedir(), fsImpl = fs } = {}) {
  const file = serviceFile({ platform, home });
  if (!file || ownership(file, fsImpl) !== "ours") return null;
  const read = (f) => {
    try {
      return fsImpl.readFileSync(f, "utf8");
    } catch {
      return "";
    }
  };
  let found = null;
  if (serviceKind(platform) === "launchd") {
    const v = plistEnv(read(file)).find((e) => e.name === name);
    found = v ? xmlUnescape(v.value) : null;
  } else {
    let dropIns = [];
    try {
      dropIns = fsImpl.readdirSync(`${file}.d`).filter((n) => n.endsWith(".conf")).sort().map((n) => path.join(`${file}.d`, n));
    } catch {
      // none
    }
    for (const f of [file, ...dropIns]) {
      for (const [, line] of unitLines(read(f))) {
        if (!line.startsWith("Environment=")) continue;
        if (line === "Environment=") found = null; // systemd: everything set before is cleared
        for (const a of assignments(line)) if (a.name === name) found = a.value;
      }
    }
  }
  return found;
}

/** The config file our own service is set to read, or null (no service of ours, or it names none). */
export function serviceConfigFile(where = {}) {
  let found = serviceVar("ORCA_SEATLINK_CONFIG", where);
  if (found && serviceKind(where.platform ?? process.platform) === "systemd") found = unreadWord(found) ? null : systemdRead(found, where.home ?? os.homedir());
  return found && path.isAbsolute(found) ? found : null;
}

const joinPath = (now, before) => [...new Set([...now.split(":"), ...before.split(":")].filter(Boolean))].join(":");

// Keys seatlink writes that are a matter of taste: the person's value stays.
const PLIST_SETTINGS = new Set(["StandardOutPath", "StandardErrorPath", "ThrottleInterval"]);
// Keys a unit may give more than once: a line of the person that differs from ours stays.
const UNIT_LISTS = new Set(["After", "Wants", "WantedBy"]);

// What the person's old service file says beyond what seatlink writes stays in the new one: their
// variables, their other settings, and the folders that were on PATH.
function keepFromOld(next, old, kind) {
  const ours = new Set(["PATH", "ORCA_SEATLINK_CONFIG"]);
  if (kind === "launchd") {
    const before = plistEnv(old);
    const oldPath = before.find((e) => e.name === "PATH")?.value ?? "";
    let out = next.replace(/(<key>PATH<\/key>\s*<string>)([^<]*)(<\/string>)/, (_, a, now, b) => `${a}${joinPath(now, oldPath)}${b}`);
    const mine = before.filter((e) => !ours.has(e.name)).map((e) => `${e.raw}\n    `).join("");
    out = out.replace(/(<key>EnvironmentVariables<\/key>\s*<dict>[\s\S]*?)(<key>PATH<\/key>)/, (_, a, b) => `${a}${mine}${b}`);
    const written = plistEntries(next);
    for (const [key, entry] of plistEntries(old)) {
      if (!written.has(key)) out = out.replace(/\n<\/dict>\s*<\/plist>/, (end) => `\n  ${entry}${end}`);
      else if (PLIST_SETTINGS.has(key)) out = out.replace(written.get(key), () => entry);
    }
    return out;
  }
  const written = new Set(unitLines(next).map(([s, l]) => `${s} ${l.split("=")[0]}`));
  const lines = new Set(unitLines(next).map(([s, l]) => `${s} ${l}`));
  const extra = new Map(); // section -> lines
  const add = (section, line) => extra.set(section, [...(extra.get(section) ?? []), line]);
  let oldPath = "";
  for (const [section, line] of unitLines(old)) {
    if (line.startsWith("Environment=")) {
      for (const a of assignments(line)) {
        if (a.name === "PATH") oldPath = a.value;
        else if (!ours.has(a.name)) add(section, `Environment=${a.raw}`);
      }
    } else if (UNIT_LISTS.has(line.split("=")[0]) ? !lines.has(`${section} ${line}`) : !written.has(`${section} ${line.split("=")[0]}`)) add(section, line);
  }
  let out = next.replace(/^Environment="PATH=([^"\n]*)"$/m, (_, now) => `Environment="PATH=${joinPath(now, oldPath)}"`);
  for (const [section, lines] of extra) {
    const at = out.indexOf(`\n${section}\n`);
    if (at < 0) {
      out += `\n${section}\n${lines.join("\n")}\n`;
      continue;
    }
    const end = out.indexOf("\n\n", at + section.length + 2);
    const cut = end < 0 ? out.trimEnd().length : end;
    out = `${out.slice(0, cut)}\n${lines.join("\n")}${out.slice(cut)}`;
  }
  return out;
}

// Every file of this name that can be run, in the order of the PATH. Relative folders are left out.
export function allOnPath(name, pathEnv = "", fsImpl = fs) {
  const found = [];
  for (const dir of pathEnv.split(path.delimiter).filter((d) => path.isAbsolute(d))) {
    const file = path.join(dir, name);
    try {
      if (fsImpl.statSync(file).isFile()) {
        fsImpl.accessSync(file, fs.constants.X_OK);
        found.push(file);
      }
    } catch {
      // not here
    }
  }
  return found;
}

// Another program is called `orca` too: the GNOME screen reader, which starts speaking when it is run
// with words it does not know. So the one question asked of an unknown `orca` ends in --help: the
// screen reader prints its own help and exits, and Orca's CLI answers without the app, open or closed.
// An Orca too old to have `bot list` answers with its list of commands. Orca's command line puts its
// own name into the help: `orca-ide` when the desktop app's one is started without ORCA_CLI_COMMAND,
// as a service and an ordinary terminal do, and `orca-dev` for a build of one's own.
export function answersLikeOrca(stdout) {
  return /^Usage: orca(?:-[a-z]+)? (bot list|<command>)/m.test(stdout);
}

export const ORCA_PROBE_MS = 10_000;

// Which `orca` is Orca's, for a person's command and for the service file. In this order: the one in
// the folders our service file already names, every one on the terminal's PATH, the place
// resolveOrcaCli() knows, the folders every service looks in. Returns { orca } for the first
// that answers like Orca; otherwise { orca: null, other }, `other` naming a program that does not.
export async function findOrca({ orcaCli, env = {}, run = runCommand, platform = process.platform, home = os.homedir(), node = process.execPath, fsImpl = fs }) {
  const name = path.isAbsolute(orcaCli) ? "orca" : orcaCli;
  const kind = serviceKind(platform);
  const file = serviceFile({ platform, home });
  let known = "";
  if (file && ownership(file, fsImpl) === "ours") {
    const said = serviceVar("PATH", { platform, home, fsImpl }) ?? "";
    known = kind === "systemd" ? systemdRead(said, home) : said;
  }
  const places = [
    ...allOnPath(name, known, fsImpl),
    ...allOnPath(name, env.PATH, fsImpl),
    ...(path.isAbsolute(orcaCli) ? [orcaCli] : []),
    ...allOnPath(name, servicePath({ node, platform }), fsImpl),
  ];
  let other = null;
  for (const orca of new Set(places)) {
    const answer = await run(orca, ["bot", "list", "--help"], { timeoutMs: ORCA_PROBE_MS, killSignal: "SIGKILL" });
    if (answersLikeOrca(answer.stdout)) return { orca };
    if (answer.code !== "ENOENT") other ??= orca;
  }
  return { orca: null, other };
}

export const notOrca = (other) => (other ? ` There is another program called orca at ${other}; it is not Orca.` : "");

// The service's PATH: the orca CLI's directory first, then the usual system dirs.
export function servicePath({ orcaCli, node, platform = process.platform }) {
  const dirs = [];
  if (orcaCli && path.isAbsolute(orcaCli)) dirs.push(path.dirname(orcaCli));
  if (node && path.isAbsolute(node)) dirs.push(path.dirname(node));
  if (platform === "darwin") dirs.push("/opt/homebrew/bin", "/usr/local/bin");
  dirs.push("/usr/local/bin", "/usr/bin", "/bin");
  if (platform === "darwin") dirs.push("/usr/sbin", "/sbin");
  return [...new Set(dirs)].join(":");
}

export function renderSystemdUnit({ node, pluginDir = PLUGIN_DIR, configFile, pathEnv, template }) {
  const t = template ?? fs.readFileSync(path.join(PLUGIN_DIR, "systemd", UNIT_NAME), "utf8");
  const out = t
    .replaceAll("__NODE__", systemdEscape(node))
    .replaceAll("__SEATLINK_DIR__", systemdEscape(pluginDir))
    .replaceAll("__CONFIG__", systemdEscape(configFile))
    .replaceAll("__PATH__", systemdEscape(pathEnv));
  // Comments still name the placeholders; only real lines must be filled.
  if (out.split("\n").some((l) => !l.startsWith("#") && l.includes("__"))) throw new Error("unit template has an unfilled placeholder");
  return `# ${OWNER_MARKER}\n${out}`;
}

// The plist template stays exactly as launchd/README.md documents it; this fills the same three
// placeholders, puts the orca CLI's directory on PATH and names the config explicitly.
export function renderLaunchdPlist({ node, pluginDir = PLUGIN_DIR, home, configFile, pathEnv, template }) {
  let out = template ?? fs.readFileSync(path.join(PLUGIN_DIR, "launchd", `${LAUNCHD_LABEL}.plist`), "utf8");
  out = out
    .replaceAll("__NODE__", xmlEscape(node))
    .replaceAll("__SEATLINK_DIR__", xmlEscape(pluginDir))
    .replaceAll("__HOME__", xmlEscape(home));
  out = out.replace(
    /(<key>PATH<\/key>\s*<string>)[^<]*(<\/string>)/,
    `$1${xmlEscape(pathEnv)}$2\n    <key>ORCA_SEATLINK_CONFIG</key>\n    <string>${xmlEscape(configFile)}</string>`,
  );
  const body = out.replace(/<!--[\s\S]*?-->/g, "");
  if (body.includes("__")) throw new Error("plist template has an unfilled placeholder");
  return out.replace(/(<plist[^>]*>)/, `<!-- ${OWNER_MARKER} -->\n$1`);
}

// Who owns the canonical service file: "none" (no file), "ours" (a regular file carrying
// OWNER_MARKER) or "foreign" (anything else, including a symlink or an unreadable file).
export function ownership(file, fsImpl = fs) {
  let st;
  try {
    st = fsImpl.lstatSync(file);
  } catch (e) {
    return e.code === "ENOENT" ? "none" : "foreign";
  }
  if (!st.isFile()) return "foreign";
  try {
    return fsImpl.readFileSync(file, "utf8").includes(OWNER_MARKER) ? "ours" : "foreign";
  } catch {
    return "foreign";
  }
}

const foreignRefusal = (file) => ({
  ok: false,
  code: "foreign_service",
  what: `${file} exists, but \`seatlink service install\` did not write it (it has no "${OWNER_MARKER}" line), so seatlink leaves it alone.`,
  todo: "If it is an older seatlink service you set up by hand, stop it and remove that file yourself (on a Mac, launchd/README.md \"Roll back\" shows how), then run `seatlink service install` again. Otherwise keep it, and don't install a second seatlink.",
  who: "you (or whoever set that service up)",
});

// What the service manager says about our canonical job, independent of any file:
//   "absent"     positively not loaded (systemd LoadState not-found; launchd "Could not find service")
//   "ours-path"  loaded from exactly our file
//   "other-path" loaded from some other file
//   "unknown"    anything else (an error, a timeout, a masked unit, an answer we can't read)
// Only "absent" and "ours-path" ever allow a change.
export async function managerView({ platform = process.platform, uid = process.getuid?.(), file, run = runCommand }) {
  if (serviceKind(platform) === "systemd") {
    const load = await run("systemctl", ["--user", "show", "-p", "LoadState", "--value", UNIT_NAME]);
    if (!load.ok) return { state: "unknown", detail: (load.stderr || load.stdout).trim().slice(0, 200) || `exit ${load.code}` };
    const ls = load.stdout.trim();
    if (ls === "not-found") return { state: "absent" };
    if (ls !== "loaded") return { state: "unknown", detail: `LoadState=${ls || "empty"}` };
    const frag = await run("systemctl", ["--user", "show", "-p", "FragmentPath", "--value", UNIT_NAME]);
    const at = frag.ok ? frag.stdout.trim() : "";
    if (!at) return { state: "unknown", detail: "no unit path reported" };
    return at === file ? { state: "ours-path" } : { state: "other-path", detail: at };
  }
  const r = await run("launchctl", ["print", `gui/${uid}/${LAUNCHD_LABEL}`]);
  if (!r.ok) return cleanRun(r) && /could not find service/i.test(`${r.stderr}\n${r.stdout}`) ? { state: "absent" } : { state: "unknown", detail: `${(r.stderr || r.stdout).trim().slice(0, 200) || "nothing"} (exit ${r.code})` };
  const at = /^\s*path = (.+)$/m.exec(r.stdout)?.[1]?.trim();
  if (!at) return { state: "unknown", detail: "no plist path reported" };
  return at === file ? { state: "ours-path" } : { state: "other-path", detail: at };
}

// May seatlink change the service? Only when our marked file (or no file) sits at the canonical
// path AND the manager positively reports the job absent, or loaded from that very file.
// Limit: the check and the change are separate steps. Another process running as the SAME user
// could swap the file in between; seatlink does not defend against code already running as you
// (that code could edit the unit directly anyway). Other users cannot: the folders are yours.
async function mayChange({ platform, uid, file, run, fsImpl, requireOurs }) {
  const owner = ownership(file, fsImpl);
  if (owner === "foreign") return foreignRefusal(file);
  if (requireOurs && owner !== "ours") return { ok: false, code: "not_installed", what: "No background service set up by seatlink is installed.", todo: "Run: seatlink service install", who: "you" };
  const view = await managerView({ platform, uid, file, run });
  const fine = view.state === "absent" || (view.state === "ours-path" && owner === "ours");
  if (fine) return null;
  return {
    ok: false,
    code: "ownership_unconfirmed",
    what: view.state === "other-path"
      ? `A service with seatlink's name is loaded from ${view.detail}, not from ${file}, so seatlink leaves it alone.`
      : `Seatlink could not confirm who owns the loaded service with its name (${view.state === "ours-path" ? "loaded from its path, but that file has no seatlink marker" : view.detail ?? view.state}), so it changes nothing.`,
    todo: serviceKind(platform) === "systemd"
      ? "Look at it with `systemctl --user status mupot-seatlink.service`. If it is an old seatlink you set up by hand, stop and remove it yourself, then run `seatlink service install` again."
      : "Look at it with `launchctl print gui/$(id -u)/com.mumega.mupot-seatlink`. If it is an old seatlink you set up by hand, stop and remove it yourself (launchd/README.md, \"Roll back\"), then run `seatlink service install` again.",
    who: "you",
  };
}

// Other seatlink servers on this machine. Returns a list of plain-words findings (empty = none).
// A systemctl answer counts only from a clean run (it exited with a number, no timeout or exec error)
// with the exit code systemctl documents for that answer. Anything else is "unknown", whatever
// partial output it printed. `why` keeps where the answer came from.
const BUSY_ACTIVE = new Set(["activating", "reloading", "deactivating"]);
const ON_ENABLED = new Set(["enabled", "enabled-runtime", "linked", "linked-runtime", "alias"]);
const cleanRun = (r) => typeof r.code === "number";
const why = (cmd, r) => `${cmd}: ${String(r.stdout ?? "").trim() || "nothing"} (exit ${r.code})`;
export function activeState(r) {
  const v = String(r.stdout ?? "").trim();
  if (!cleanRun(r)) return "unknown";
  if (v === "active" && r.code === 0) return "running";
  if ((v === "inactive" || v === "failed") && r.code === 3) return "stopped";
  if (BUSY_ACTIVE.has(v)) return "busy";
  return "unknown";
}
export function enabledState(r) {
  const v = String(r.stdout ?? "").trim();
  if (!cleanRun(r)) return "unknown";
  if (ON_ENABLED.has(v) && r.code === 0) return "enabled";
  if (v === "disabled" && r.code === 1) return "disabled";
  return "unknown";
}

export async function findOtherServers({ platform = process.platform, home = os.homedir(), uid = process.getuid?.(), run = runCommand, fsImpl = fs, ownPid = null } = {}) {
  const found = [];
  const samePid = new Set();
  const kind = serviceKind(platform);
  const dir = kind === "launchd" ? path.join(home, "Library/LaunchAgents") : path.join(home, ".config/systemd/user");
  const own = kind === "launchd" ? `${LAUNCHD_LABEL}.plist` : UNIT_NAME;
  let names = [];
  try {
    names = fsImpl.readdirSync(dir);
  } catch (e) {
    // No folder means no units. Any other error means we could not look: say so (fail closed).
    if (e.code !== "ENOENT") found.push(`seatlink could not read ${dir} to check for another seatlink (${e.code})`);
    names = [];
  }
  for (const n of names) {
    if (!(n.endsWith(".service") || n.endsWith(".plist"))) continue;
    if (n === own) {
      if (ownership(path.join(dir, n), fsImpl) === "foreign") found.push(`${path.join(dir, n)} has seatlink's service name but was not written by \`seatlink service install\``);
      continue;
    }
    let text = "";
    try {
      text = fsImpl.readFileSync(path.join(dir, n), "utf8");
    } catch (e) {
      found.push(`seatlink could not read ${path.join(dir, n)} to check whether it runs seatlink (${e.code ?? "error"})`);
      continue;
    }
    if (!text.includes("run-headless.mjs")) continue;
    if (kind === "systemd") {
      const ra = await run("systemctl", ["--user", "is-active", n]);
      const re = await run("systemctl", ["--user", "is-enabled", n]);
      const a = activeState(ra);
      const e = enabledState(re);
      const provenance = `${why("is-active", ra)}; ${why("is-enabled", re)}`;
      if (a === "running" || a === "busy" || e === "enabled") {
        found.push(`systemd user unit ${n} runs seatlink (${provenance})`);
        // Its own process is the same server: don't count it again below.
        const main = (await run("systemctl", ["--user", "show", "-p", "MainPID", "--value", n])).stdout.trim();
        if (/^[1-9]\d*$/.test(main)) samePid.add(main);
      } else if (!(a === "stopped" && e === "disabled")) {
        // Only a clean, positive "off" (stopped and disabled) counts as off. Anything else is unknown.
        found.push(`seatlink could not check whether ${n} (which runs seatlink) is running (${provenance})`);
      }
    } else {
      found.push(`LaunchAgent ${path.join(dir, n)} runs seatlink`);
    }
  }
  const ps = await run("pgrep", ["-u", String(uid ?? ""), "-f", "run-headless\\.mjs"].filter((a) => a !== ""));
  // pgrep exits 1 for "no match"; anything else (missing, error) means we could not look.
  if (!ps.ok && ps.code !== 1) found.push(`seatlink could not check for running seatlink processes (pgrep: ${ps.code})`);
  if (ps.ok) {
    for (const pid of ps.stdout.split(/\s+/).filter(Boolean)) {
      if (ownPid && pid === String(ownPid)) continue;
      if (samePid.has(pid)) continue;
      if (pid === String(process.pid)) continue;
      found.push(`a seatlink process is running (pid ${pid})`);
    }
  }
  return found;
}

async function ownMainPid({ platform, uid, run }) {
  if (serviceKind(platform) === "systemd") {
    const r = await run("systemctl", ["--user", "show", "-p", "MainPID", "--value", UNIT_NAME]);
    const pid = r.stdout.trim();
    return r.ok && pid && pid !== "0" ? pid : null;
  }
  const r = await run("launchctl", ["print", `gui/${uid}/${LAUNCHD_LABEL}`]);
  const m = /\bpid = (\d+)/.exec(r.stdout);
  return r.ok && m ? m[1] : null;
}

// Keeps `old` beside the service file and returns where, or null when there is nothing to add. The
// first copy of a version is <file>.before-<version>, made also when the file stays the same (the way
// back needs one). A later text that is about to be changed gets .2, .3; no copy is ever replaced. It is
// written under another name and then renamed, so a full disk leaves no half copy.
function keepCopy(file, old, mode, fsImpl, changing) {
  const base = `${file}.before-${currentVersion()}`;
  let copy = base;
  for (let n = 2; ; n++) {
    let there;
    try {
      there = fsImpl.lstatSync(copy);
    } catch (e) {
      if (e.code === "ENOENT") break;
      throw e;
    }
    if (!changing) return null;
    if (there.isFile() && fsImpl.readFileSync(copy, "utf8") === old) return copy;
    copy = `${base}.${n}`;
  }
  const tmp = `${base}.${process.pid}.tmp`;
  try {
    fsImpl.rmSync(tmp, { force: true });
    fsImpl.writeFileSync(tmp, old, { mode: 0o600, flag: "wx" });
    fsImpl.chmodSync(tmp, mode);
    fsImpl.renameSync(tmp, copy);
  } catch (e) {
    fsImpl.rmSync(tmp, { force: true });
    throw e;
  }
  return copy;
}

// `launchctl bootout` returns before the old service has ended, and launchd refuses a bootstrap of
// the same label until it has (error 5, "Input/output error"). So every start on a Mac goes through
// here: unload, wait until launchd no longer knows the label, load, and load again for a refusal
// that can pass. All waiting together ends after about START_WAIT_MS.
export const START_WAIT_MS = 30_000;
const passing = (r) => [5, 36, 37].includes(r.code);
const pauseFor = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function launchdStart({ uid, file, run = runCommand, io = null, sleep = pauseFor, signals = process, exit = (code) => process.exit(code) }) {
  const target = `gui/${uid}/${LAUNCHD_LABEL}`;
  // Stopped here, the service would be left unloaded. So the first Ctrl-C only says that.
  let pressed = 0;
  const onInt = () => {
    if (++pressed === 1) return io?.say("  Still starting the background service: stopping now would leave it off. Press Ctrl-C again to stop anyway.");
    io?.say("  Stopped. No bot may be woken now. Run: seatlink service restart");
    exit(130);
  };
  signals.on("SIGINT", onInt);
  try {
    await run("launchctl", ["bootout", target]); // refused when nothing is loaded, which is fine
    let left = START_WAIT_MS;
    let said = false;
    const wait = async (ms) => {
      if (!said) io?.say("  Waiting for the old background service to end (up to 30 seconds)...");
      said = true;
      const pause = Math.min(ms, left);
      left -= pause;
      await sleep(pause);
    };
    for (let ms = 500; left > 0; ms = Math.min(ms * 2, 2000)) {
      const r = await run("launchctl", ["print", target]);
      if (!r.ok && cleanRun(r) && /could not find service/i.test(`${r.stderr}\n${r.stdout}`)) break;
      await wait(ms);
    }
    const args = ["bootstrap", `gui/${uid}`, file];
    for (let ms = 1000; ; ms *= 2) {
      const r = await run("launchctl", args);
      if (r.ok) return { ok: true };
      if (!passing(r) || left <= 0) return { ok: false, args, detail: (r.stderr || r.stdout).trim().slice(0, 300) || `exit ${r.code}` };
      await wait(ms);
    }
  } finally {
    signals.off("SIGINT", onInt);
  }
}

const MAC_START_TODO = "Run: seatlink service restart. If it is refused again, `launchctl print-disabled gui/$(id -u)` shows whether the service was switched off.";
// systemd stops the old process before it starts the new one, and waits for it: stop() may take 45 s.
const SYSTEMD_RESTART_MS = 100_000;

// Installs (or re-installs: same file, then restart) the service. Returns { ok, file } or
// { ok: false, what, todo, who }. `config` is the loaded fleets.json: the plugin must not also serve.
export async function installService({
  platform = process.platform,
  home = os.homedir(),
  uid = process.getuid?.(),
  node = process.execPath,
  pluginDir = PLUGIN_DIR,
  configFile,
  config,
  orcaCli,
  env = process.env,
  run = runCommand,
  fsImpl = fs,
  io,
  sleep,
  signals,
  exit,
}) {
  const kind = serviceKind(platform);
  if (!kind) return { ok: false, what: `seatlink has no background service for ${platform}`, todo: "Run `node run-headless.mjs` from the seatlink folder yourself, or use macOS or Linux.", who: "you" };
  if (config?.serve !== "headless" && config?.serve !== "launchd") {
    return { ok: false, code: "serve_not_set", what: "Your config does not say the background service is this machine's only seatlink, so the Orca plugin could also serve and wake bots twice", todo: 'Let seatlink set "serve": "headless" in your config (seatlink service install asks), or add it yourself.', who: "you" };
  }
  const file = serviceFile({ platform, home });
  const ours = ownership(file, fsImpl) === "ours";
  const where = { platform, home, fsImpl };
  if (ours && kind === "systemd") {
    const word = unreadWord(serviceVar("PATH", where) ?? "") ?? unreadWord(serviceVar("ORCA_SEATLINK_CONFIG", where) ?? "");
    if (word) {
      return { ok: false, code: "unit_word", what: `Your service file says "${word}", which seatlink does not read, so the file was left as it is.`, todo: `Write the folder out in ${file}, then run \`seatlink service install\`.`, who: "you" };
    }
  }
  // This terminal may not know `orca` (only Orca's own terminals do, on some computers), or know
  // another program of that name. Without Orca in its folders the service could wake no bot.
  const found = orcaCli ? await findOrca({ orcaCli, env, run, platform, home, node, fsImpl }) : null;
  const orca = found?.orca;
  const bad = checkPaths({ node, pluginDir, configFile, home, ...(orca ? { orca } : {}) });
  if (bad) return { ok: false, what: bad, todo: "Install seatlink and keep its config in a folder whose path has no quotes, backslashes, $ or backticks.", who: "you" };
  const blocked = await mayChange({ platform, uid, file, run, fsImpl, requireOurs: false });
  if (blocked) return blocked;
  if (found && !orca) {
    return {
      ok: false,
      code: "orca_missing",
      what: (ours
        ? "The `orca` command was not found, here or where the background service looks, so the service file was left as it is."
        : "The `orca` command was not found, so no background service was set up: it could wake no bot.") + notOrca(found.other),
      todo: "Run `seatlink service install` in a terminal inside Orca, where `orca` works.",
      who: "you",
    };
  }
  // Our own running service's pid is not "another server"; nothing else is exempt.
  const own = ownership(file, fsImpl) === "ours" ? await ownMainPid({ platform, uid, run }) : null;
  const others = await findOtherServers({ platform, home, uid, run, fsImpl, ownPid: own });
  const unknown = others.filter((o) => o.startsWith("seatlink could not"));
  if (unknown.length) {
    return {
      ok: false,
      code: "scan_unknown",
      what: `Seatlink could not check whether another seatlink is running on this machine: ${unknown.join("; ")}. It changed nothing.`,
      todo: "Fix what it could not check (or check by hand that no other seatlink runs), then run the command again.",
      who: "you",
    };
  }
  if (others.length) {
    return {
      ok: false,
      code: "other_server",
      what: `Another seatlink already serves this machine: ${others.join("; ")}`,
      todo: "Keep that one, or stop and disable it first (it was not installed by this command, so seatlink will not touch it). Two seatlinks would wake each bot twice.",
      who: "you (or whoever set that one up)",
    };
  }
  const pathEnv = servicePath({ orcaCli: orca, node, platform });
  const badPath = checkPaths({ PATH: pathEnv });
  if (badPath) return { ok: false, what: badPath, todo: "Install the orca command in a folder whose path has no quotes, backslashes, $ or backticks.", who: "you" };
  let text = kind === "systemd"
    ? renderSystemdUnit({ node, pluginDir, configFile, pathEnv })
    : renderLaunchdPlist({ node, pluginDir, home, configFile, pathEnv });
  const old = ours ? fsImpl.readFileSync(file, "utf8") : null;
  if (ours) text = keepFromOld(text, old, kind);
  fsImpl.mkdirSync(path.dirname(file), { recursive: true });
  // A file that was there keeps its permissions, and so does the copy of it: the way back.
  const mode = ours ? fsImpl.statSync(file).mode & 0o777 : null;
  let copy = null;
  if (ours) {
    try {
      copy = keepCopy(file, old, mode, fsImpl, text !== old);
    } catch (e) {
      return { ok: false, what: `Seatlink could not keep a copy of your service file beside it (${e.code}), so it changed nothing.`, todo: `Make room or make ${path.dirname(file)} writable, then run this again.`, who: "you" };
    }
  }
  const tmp = `${file}.${process.pid}.tmp`;
  fsImpl.writeFileSync(tmp, text, { mode: mode === null ? 0o644 : 0o600 });
  if (mode !== null) fsImpl.chmodSync(tmp, mode);
  fsImpl.renameSync(tmp, file);
  if (copy) io?.note(`Your old service file is kept at ${copy}.`);
  if (kind === "launchd") {
    const r = await launchdStart({ uid, file, run, io, sleep, signals, exit });
    if (!r.ok) return { ok: false, code: "service_not_started", file, what: `\`launchctl ${r.args.join(" ")}\` failed: ${r.detail}. The background service is not running, so no bot is being woken.`, todo: MAC_START_TODO, who: "you" };
    return { ok: true, file, kind, ...(copy ? { copy } : {}) };
  }
  for (const args of [["--user", "daemon-reload"], ["--user", "enable", UNIT_NAME], ["--user", "restart", UNIT_NAME]]) {
    const r = await run("systemctl", args, args[1] === "restart" ? { timeoutMs: SYSTEMD_RESTART_MS } : undefined);
    if (!r.ok) return { ok: false, file, what: `\`systemctl ${args.join(" ")}\` failed: ${(r.stderr || r.stdout).trim().slice(0, 300) || `exit ${r.code}`}`, todo: "Check that your login session has a systemd user manager (`systemctl --user status`). On a server, run `sudo loginctl enable-linger $USER` once, then try again.", who: "you" };
  }
  return { ok: true, file, kind, ...(copy ? { copy } : {}) };
}

// Uninstall stops nothing itself: it prints the exact commands, so nothing is ever reported
// stopped that the service manager did not stop in front of you.
export function uninstallCommands({ platform = process.platform } = {}) {
  return serviceKind(platform) === "systemd"
    ? [`systemctl --user disable --now ${UNIT_NAME}`, "systemctl --user daemon-reload", `systemctl --user status ${UNIT_NAME}   # must say inactive (dead) and disabled`]
    : [`launchctl bootout gui/$(id -u)/${LAUNCHD_LABEL}`, `launchctl print gui/$(id -u)/${LAUNCHD_LABEL}   # must say it could not find the service (that can take some seconds)`];
}

export async function uninstallService({ platform = process.platform, home = os.homedir(), fsImpl = fs } = {}) {
  const kind = serviceKind(platform);
  const file = serviceFile({ platform, home });
  const owner = kind ? ownership(file, fsImpl) : "none";
  if (owner === "none") return { ok: true, installed: false, file };
  if (owner === "foreign") return foreignRefusal(file);
  return { ok: true, installed: true, file, commands: uninstallCommands({ platform }) };
}

// { installed, running, pid, detail }
export async function serviceStatus({ platform = process.platform, home = os.homedir(), uid = process.getuid?.(), run = runCommand, fsImpl = fs } = {}) {
  const kind = serviceKind(platform);
  const file = serviceFile({ platform, home });
  if (!kind) return { installed: false, running: false, pid: null, kind: null, file: null };
  const owner = ownership(file, fsImpl);
  const installed = owner !== "none";
  if (!installed) return { installed, running: false, pid: null, kind, file, owned: false };
  if (owner === "foreign") return { installed, running: false, pid: null, kind, file, owned: false, detail: "not installed by seatlink" };
  if (kind === "systemd") {
    const ra = await run("systemctl", ["--user", "is-active", UNIT_NAME]);
    const re = await run("systemctl", ["--user", "is-enabled", UNIT_NAME]);
    const a = activeState(ra);
    const e = enabledState(re);
    const pid = await ownMainPid({ platform, uid, run });
    // state: running | stopped | unknown (busy, an error, a timeout or an odd answer).
    // enabled: true (starts at login) | false | null (unknown).
    const state = a === "running" ? "running" : a === "stopped" ? "stopped" : "unknown";
    return { installed, state, running: state === "running", enabled: e === "enabled" ? true : e === "disabled" ? false : null, pid, kind, file, owned: true, detail: `${why("is-active", ra)}; ${why("is-enabled", re)}` };
  }
  const r = await run("launchctl", ["print", `gui/${uid}/${LAUNCHD_LABEL}`]);
  const pid = /\bpid = (\d+)/.exec(r.stdout)?.[1] ?? null;
  const ls = /\bstate = (\S+(?: \S+)?)/.exec(r.stdout)?.[1];
  let state = "unknown";
  if (r.ok && cleanRun(r) && ls === "running") state = "running";
  else if (r.ok && cleanRun(r) && ls === "not running") state = "stopped";
  else if (!r.ok && cleanRun(r) && /could not find service/i.test(`${r.stderr}\n${r.stdout}`)) state = "stopped";
  // A LaunchAgent in ~/Library/LaunchAgents is loaded at every login.
  return { installed, state, running: state === "running", enabled: true, pid, kind, file, owned: true, detail: `launchctl print: ${ls ?? ((r.stderr || r.stdout).trim().slice(0, 120) || "nothing")} (exit ${r.code})` };
}

export async function restartService({ platform = process.platform, home = os.homedir(), uid = process.getuid?.(), run = runCommand, fsImpl = fs, io, sleep, signals, exit } = {}) {
  const kind = serviceKind(platform);
  const file = serviceFile({ platform, home });
  const blocked = await mayChange({ platform, uid, file, run, fsImpl, requireOurs: true });
  if (blocked) return { ...blocked, detail: blocked.what };
  if (kind === "systemd") {
    const r = await run("systemctl", ["--user", "restart", UNIT_NAME], { timeoutMs: SYSTEMD_RESTART_MS });
    return { ok: r.ok, detail: (r.stderr || r.stdout).trim() };
  }
  // kickstart needs a loaded service. Not loaded, or refused: load the file.
  const view = await managerView({ platform, uid, file, run });
  if (view.state !== "absent" && (await run("launchctl", ["kickstart", "-k", `gui/${uid}/${LAUNCHD_LABEL}`])).ok) return { ok: true, detail: "" };
  const r = await launchdStart({ uid, file, run, io, sleep, signals, exit });
  return r.ok ? { ok: true, detail: "" } : { ok: false, detail: r.detail, todo: MAC_START_TODO };
}

// After an update: is the service up, and still the same process a moment later? A program that
// ends at once is "running" only for that moment. → the serviceStatus answer
export async function confirmRunning({ sleep = pauseFor, ...where }) {
  let st = await serviceStatus(where);
  for (let i = 0; i < 10 && !st.running; i++) {
    await sleep(1000);
    st = await serviceStatus(where);
  }
  if (!st.running) return st;
  await sleep(2000);
  const again = await serviceStatus(where);
  return again.running && again.pid === st.pid ? again : { ...again, running: false };
}

// Linux only: without lingering, a user service stops when you log out. A note, never an action.
export async function lingerNote({ platform = process.platform, run = runCommand, user = os.userInfo().username } = {}) {
  if (serviceKind(platform) !== "systemd") return null;
  const r = await run("loginctl", ["show-user", user, "-p", "Linger", "--value"]);
  if (r.ok && r.stdout.trim() === "yes") return null;
  return "It runs while you are logged in. To keep it running after you log out (a server), run once: sudo loginctl enable-linger $USER";
}
