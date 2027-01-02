// A computer for scripts/install.template.sh: a loopback release server, fake npm, systemctl, launchctl,
// pgrep and a PATH of its own. Nothing real is installed, started or asked.
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { owned } from "./owned.mjs";
import { renderInstall } from "../../scripts/install-script.mjs";
import { OWNER_MARKER, UNIT_NAME } from "../../lib/setup/service-install.mjs";

export const ROOT = path.join(import.meta.dirname, "../..");
export const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).version;
export const tmp = (p = "seatlink-install-") => fs.mkdtempSync(path.join(os.tmpdir(), p));
export const sha = (b) => crypto.createHash("sha256").update(b).digest("hex");
export const which = (c) => { try { return execFileSync("sh", ["-c", `command -v ${c}`], { encoding: "utf8" }).trim(); } catch { return null; } };

// A package as `npm pack` lays it out. Its `connect` only records that it was started, unless
// `realCli`.
export function pack(version, { realCli = false } = {}) {
  const d = tmp("seatlink-pack-");
  const pkg = path.join(d, "package");
  for (const f of ["cli", "lib", "systemd", "launchd", "package.json", "orca-plugin.json", ...(realCli ? ["run-headless.mjs"] : [])]) fs.cpSync(path.join(ROOT, f), path.join(pkg, f), { recursive: true });
  for (const f of ["package.json", "orca-plugin.json"]) {
    const j = JSON.parse(fs.readFileSync(path.join(pkg, f), "utf8"));
    fs.writeFileSync(path.join(pkg, f), JSON.stringify({ ...j, version }));
  }
  if (!realCli) fs.writeFileSync(path.join(pkg, "cli/seatlink.mjs"), `#!/usr/bin/env node
import fs from "node:fs";
if (process.argv[2] === "connect") fs.appendFileSync(process.env.CONNECT_LOG, JSON.stringify({ tty: process.stdin.isTTY === true }) + "\\n");
else process.exitCode = await (await import("../lib/setup/cli.mjs")).main(process.argv.slice(2));
`, { mode: 0o755 });
  const file = path.join(d, `mupot-seatlink-${version}.tgz`);
  execFileSync("tar", ["-czf", file, "-C", d, "package"]);
  return fs.readFileSync(file);
}

export const GOOD = pack(VERSION);
export const OLD = pack("0.0.1");

export async function server(bytes = GOOD, { hang = false } = {}) {
  const asked = [];
  const s = http.createServer((req, res) => {
    asked.push(req.url);
    if (req.url !== `/download/v${VERSION}/mupot-seatlink-${VERSION}.tgz`) { res.writeHead(404).end(); return; }
    if (hang) { res.writeHead(200); res.write("x"); return; }
    res.writeHead(200).end(bytes);
  });
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  s.unref();
  return { asked, base: `http://127.0.0.1:${s.address().port}/download`, close: () => { s.closeAllConnections(); s.close(); } };
}

export const script = (base, sha256 = sha(GOOD)) => renderInstall({ version: VERSION, sha256, base });

export const FAKE_NPM = `#!/bin/sh
echo "npm $*" >> "$FAKE_LOG"
prefix=\${npm_config_prefix:-$FAKE_PREFIX}
prev=''; for a in "$@"; do [ "$prev" = --prefix ] && prefix=$a; prev=$a; file=$a; done
case "$1 $2" in
  "root -g") echo "$prefix/lib/node_modules" ;;
  "prefix -g") echo "$prefix" ;;
  "install -g")
    mkdir -p "$prefix/lib/node_modules" "$prefix/bin" || exit 1
    rm -rf "$prefix/lib/node_modules/mupot-seatlink"
    tar -xzf "$file" -C "$prefix/lib/node_modules" || exit 1
    [ -z "$FAKE_NPM_FAILS" ] || exit 1
    mv "$prefix/lib/node_modules/package" "$prefix/lib/node_modules/mupot-seatlink"
    case "$FAKE_NPM_BIN" in
      none) ;;
      nowhere) rm -rf "$prefix/lib/node_modules/mupot-seatlink" ;;
      *) ln -sfn ../lib/node_modules/mupot-seatlink/cli/seatlink.mjs "$prefix/bin/seatlink" ;;
    esac ;;
esac
`;
export const FAKE_SYSTEMCTL = `#!/bin/sh
echo "systemctl $*" >> "$FAKE_LOG"
unit="$HOME/.config/systemd/user/mupot-seatlink.service"
case "$*" in
  *LoadState*) [ -f "$unit" ] && echo loaded || echo not-found ;;
  *FragmentPath*) echo "$unit" ;;
  *MainPID*) echo 4242 ;;
  *is-active*) echo active ;;
  *is-enabled*) echo enabled ;;
esac
`;

// One computer: a HOME, a TMPDIR and a PATH that holds only what is listed here.
export function computer({ node = process.execPath } = {}) {
  const d = tmp();
  const c = { d, home: path.join(d, "home"), tmp: path.join(d, "tmp"), tools: path.join(d, "tools"), prefix: path.join(d, "global"), log: path.join(d, "log"), connects: path.join(d, "connects") };
  for (const f of [c.home, c.tmp, c.tools, path.join(c.prefix, "lib/node_modules"), path.join(c.prefix, "bin")]) fs.mkdirSync(f, { recursive: true });
  for (const t of ["sh", "dash", "bash", "uname", "readlink", "mktemp", "rm", "mkdir", "mv", "ln", "sha256sum", "shasum", "tar", "gzip", "curl", "head", "dirname", "cat", "env", "script"]) {
    const at = which(t);
    if (at) fs.symlinkSync(at, path.join(c.tools, t));
  }
  if (node) fs.symlinkSync(node, path.join(c.tools, "node"));
  const fake = (name, text) => fs.writeFileSync(path.join(c.tools, name), text, { mode: 0o755 });
  fake("npm", FAKE_NPM);
  // A computer with Orca has an `orca` command. This one has no bots.
  fake("orca", `#!/bin/sh\ncase "$*" in *--help*) echo 'Usage: orca bot list [--json]'; exit 0;; esac\necho '{"ok":true,"result":{"bots":[]}}'\n`);
  fake("systemctl", FAKE_SYSTEMCTL);
  fake("pgrep", "#!/bin/sh\nexit 1\n");
  fake("loginctl", "#!/bin/sh\necho yes\n");
  fake("launchctl", "#!/bin/sh\necho 'Could not find service' >&2; exit 113\n");
  c.env = { HOME: c.home, TMPDIR: c.tmp, PATH: c.tools, FAKE_LOG: c.log, FAKE_PREFIX: c.prefix, CONNECT_LOG: c.connects, ORCA_SEATLINK_STATE: path.join(c.home, "state") };
  c.share = path.join(c.home, ".local/share/seatlink");
  c.link = path.join(c.home, ".local/bin/seatlink");
  c.said = () => (fs.existsSync(c.log) ? fs.readFileSync(c.log, "utf8") : "");
  c.installs = () => c.said().split("\n").filter((l) => l.startsWith("npm install"));
  c.started = () => (fs.existsSync(c.connects) ? fs.readFileSync(c.connects, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []);
  c.version = (dir) => JSON.parse(fs.readFileSync(path.join(dir, "lib/node_modules/mupot-seatlink/orca-plugin.json"), "utf8")).version;
  c.put = (prefix, bytes = OLD) => {
    const f = path.join(c.d, "put.tgz");
    fs.writeFileSync(f, bytes);
    execFileSync(path.join(c.tools, "npm"), ["install", "-g", "--prefix", prefix, f], { env: c.env });
    fs.rmSync(c.log);
  };
  return c;
}

// `detached` gives the shell a session of its own, so it has no controlling terminal. The node
// programs it starts end with the test (fixtures/owned.mjs), and the shell that waits for them too.
export function run(c, text, { shell = "sh", cmd = null, onStart = null } = {}) {
  return new Promise((resolve) => {
    const env = { ...c.env, ...owned(c.env) };
    const p = spawn(path.join(c.tools, shell), cmd ? ["-c", cmd] : [], { env, cwd: c.d, detached: true });
    let out = "";
    p.stdout.on("data", (x) => { out += x; });
    p.stderr.on("data", (x) => { out += x; });
    p.stdin.on("error", () => {});
    p.stdin.end(text);
    onStart?.(p);
    p.on("close", (code, signal) => resolve({ code, signal, out }));
  });
}

export const nothingLeft = (c) => assert.deepEqual(fs.readdirSync(c.tmp), [], "the temporary folder is removed");

export const locked = [];
export const readOnly = (c) => {
  const d = path.join(c.prefix, "lib/node_modules");
  fs.chmodSync(d, 0o500);
  locked.push(d);
};
// The test run removes its temporary folder afterwards, which needs the folders writable again.
test.after(() => locked.forEach((d) => fs.chmodSync(d, 0o700)));

export function ownService(c, at = c.prefix) {
  const unit = path.join(c.home, ".config/systemd/user", UNIT_NAME);
  fs.mkdirSync(path.dirname(unit), { recursive: true });
  const program = path.join(at, "lib/node_modules/mupot-seatlink/run-headless.mjs").replace(/%/g, "%%");
  fs.writeFileSync(unit, `# ${OWNER_MARKER}\n[Service]\nExecStart="node" "${program}"\n`);
  const cfg = path.join(c.home, ".config/orca-seatlink/fleets.json");
  fs.mkdirSync(path.dirname(cfg), { recursive: true });
  fs.writeFileSync(cfg, JSON.stringify({ config_version: 1, serve: "headless", serve_lock: true, fleets: [] }));
}
