// 0.2.0: `seatlink update` (version check, checkout refusal, npm install) and
// `seatlink service` (render, refuse a second server, install/uninstall). No real git, npm,
// systemctl or launchctl runs: a fake `run` records every command.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { compareSemver, currentVersion, newestRelease, installKind, latestRelease, runCommand } from "../lib/setup/version.mjs";
import { update } from "../lib/setup/update.mjs";
import { renderSystemdUnit, renderLaunchdPlist, installService, uninstallService, serviceStatus, restartService, findOtherServers, checkPaths, servicePath, UNIT_NAME, LAUNCHD_LABEL, serviceProgram, serviceConfigFile } from "../lib/setup/service-install.mjs";
import { makeTestIo } from "../lib/setup/io.mjs";
import { main } from "../lib/setup/cli.mjs";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "seatlink-svc-"));
// Never let a CLI test resolve this checkout's own fleets.json.
const NO_SIBLING = "/nonexistent/seatlink-test/fleets.json";

function fakeRun(table = {}) {
  const calls = [];
  const run = async (cmd, args) => {
    calls.push([cmd, ...args].join(" "));
    for (const [k, v] of Object.entries(table)) if ([cmd, ...args].join(" ").startsWith(k)) return typeof v === "function" ? v(cmd, args) : { ok: true, code: 0, stdout: "", stderr: "", ...v };
    const stdout = args.join(" ") === "bot list --help" ? "Usage: orca bot list [--json]" : args.join(" ") === "bot list --json" ? '{"ok":true,"result":{"bots":[]}}' : "";
    return { ok: true, code: 0, stdout, stderr: "" };
  };
  run.calls = calls;
  return run;
}

test("semver: release > prerelease, numeric compare, junk lowest", () => {
  assert.equal(compareSemver("0.2.0", "0.10.0"), -1);
  assert.equal(compareSemver("1.0.0", "1.0.0-rc.1"), 1);
  assert.equal(compareSemver("0.2.0", "0.2.0"), 0);
  assert.equal(compareSemver("x", "0.0.1"), -1);
});

const SHA = (buf) => crypto.createHash("sha256").update(buf).digest("hex");
const rel = (v, { draft = false, prerelease = false, asset = true, digest = null, tag = `v${v}` } = {}) => ({
  tag_name: tag, draft, prerelease,
  assets: asset ? [{ name: `mupot-seatlink-${v}.tgz`, browser_download_url: `https://github.com/Mumega-com/seatlink/releases/download/${tag}/mupot-seatlink-${v}.tgz`, size: 10, ...(digest ? { digest: `sha256:${digest}` } : {}) }] : [],
});

test("newest release: published seatlink releases with their package file only (no drafts, prereleases, other tags)", () => {
  const best = newestRelease([rel("0.2.0"), rel("0.10.1"), rel("0.3.0"), rel("1.0.0", { draft: true }), rel("0.9.0", { prerelease: true }), rel("0.11.0", { asset: false }), rel("9.9.9", { tag: "seatlink-v9.9.9" }), rel("1.0.0-rc.1")]);
  assert.equal(best.version, "0.10.1");
  assert.equal(best.url, "https://github.com/Mumega-com/seatlink/releases/download/v0.10.1/mupot-seatlink-0.10.1.tgz");
  assert.equal(best.sha256, null);
  assert.equal(newestRelease([rel("0.2.1", { digest: "a".repeat(64) })]).sha256, "a".repeat(64));
  assert.equal(newestRelease([rel("0.2.1", { digest: "A".repeat(64) })]).sha256, "a".repeat(64), "uppercase hex is accepted");
  // An asset served from anywhere but this repo's release downloads is not a release.
  const elsewhere = rel("0.9.9");
  elsewhere.assets[0].browser_download_url = "https://evil.example/mupot-seatlink-0.9.9.tgz";
  assert.equal(newestRelease([elsewhere]), null);
  assert.equal(newestRelease({ message: "Not Found" }), null);
  assert.equal(newestRelease([]), null);
});

test("install kind: inside node_modules is an npm package; anything else (a clone, a folder in a bigger repo) is a checkout", () => {
  const d = tmp();
  const pkg = path.join(d, "lib", "node_modules", "mupot-seatlink");
  fs.mkdirSync(pkg, { recursive: true });
  assert.equal(installKind(pkg), "package");
  assert.equal(installKind(d), "checkout");
  // npm link: node_modules holds a symlink to a clone, which is a checkout.
  const clone = path.join(d, "clone");
  fs.mkdirSync(clone);
  const linked = path.join(d, "lib", "node_modules", "linked");
  fs.symlinkSync(clone, linked);
  assert.equal(installKind(linked), "checkout");
});

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

test("latestRelease reads the public GitHub releases list and names every failure plainly", async () => {
  let seen;
  const ok = await latestRelease({ fetchImpl: async (url, init) => ((seen = { url, init }), json([rel("0.2.1")])) });
  assert.equal(seen.url, "https://api.github.com/repos/Mumega-com/seatlink/releases?per_page=100");
  assert.equal(seen.init.headers.Authorization, undefined, "no credential is sent");
  assert.deepEqual([ok.ok, ok.latest], [true, "0.2.1"]);
  assert.equal((await latestRelease({ fetchImpl: async () => json({}, 403) })).reason, "rate_limited");
  assert.equal((await latestRelease({ fetchImpl: async () => json({}, 404) })).reason, "no_repo");
  assert.equal((await latestRelease({ fetchImpl: async () => { throw new Error("offline"); } })).reason, "unreachable");
  assert.equal((await latestRelease({ fetchImpl: async () => json([]) })).reason, "no_releases");
  // No environment variable retargets the release source.
  let url2;
  const saved = process.env.SEATLINK_RELEASES_API;
  process.env.SEATLINK_RELEASES_API = "https://evil.example/releases";
  try {
    await latestRelease({ fetchImpl: async (url) => ((url2 = url), json([])) });
  } finally {
    if (saved === undefined) delete process.env.SEATLINK_RELEASES_API;
    else process.env.SEATLINK_RELEASES_API = saved;
  }
  assert.equal(url2, "https://api.github.com/repos/Mumega-com/seatlink/releases?per_page=100");
});

// A package-installed seatlink under <d>/nm/mupot-seatlink, with npm's global root at <d>/nm.
function pkgInstall() {
  const d = tmp();
  const root = path.join(d, "nm", "mupot-seatlink");
  fs.mkdirSync(root, { recursive: true });
  return { d, root, npmRoot: { stdout: path.join(d, "nm") + "\n" } };
}

// A fetch that serves the release list and the tarball bytes.
function releaseFetch({ version = "0.2.1", bytes = Buffer.from("fake-tgz-bytes"), digest = SHA(bytes), status = 200, redirectTo = null } = {}) {
  const calls = [];
  const f = async (url, init) => {
    calls.push(url);
    if (url.includes("api.github.com")) return json([rel("0.2.0"), rel(version, { digest })]);
    assert.equal(init?.redirect, "manual", "redirects are followed by hand, hop by hop");
    if (redirectTo && url.startsWith("https://github.com/")) return new Response(null, { status: 302, headers: { location: redirectTo } });
    return new Response(bytes, { status, headers: { "content-length": String(bytes.length) } });
  };
  f.calls = calls;
  return f;
}

test("update: up to date does nothing", async () => {
  const io = makeTestIo();
  const run = fakeRun();
  assert.equal(await update({ io, run, fetchImpl: async () => json([rel("0.2.0")]), current: "0.2.0", kind: "package" }), 0);
  assert.match(io.text(), /latest release/);
  assert.ok(!run.calls.some((c) => c.startsWith("npm")));
});

test("update --check only tells you; nothing is downloaded or installed", async () => {
  const io = makeTestIo();
  const run = fakeRun();
  const fetchImpl = releaseFetch();
  assert.equal(await update({ io, run, fetchImpl, current: "0.2.0", kind: "package", check: true }), 0);
  assert.match(io.text(), /newer seatlink is out: 0\.2\.1/);
  assert.match(io.text(), /seatlink update/);
  assert.equal(fetchImpl.calls.length, 1, "only the release list");
  assert.ok(!run.calls.some((c) => c.startsWith("npm")));
});

test("update refuses a git checkout (a server running from a clone): it says to use git, downloads and installs nothing", async () => {
  const io = makeTestIo();
  const run = fakeRun();
  const fetchImpl = releaseFetch({ version: "0.3.0" });
  assert.equal(await update({ io, run, fetchImpl, current: "0.2.0", kind: "checkout", root: "/srv/seatlink-checkout", yes: true }), 1);
  assert.match(io.text(), /git checkout/);
  assert.match(io.text(), /git -C \/srv\/seatlink-checkout pull/);
  assert.equal(fetchImpl.calls.length, 1);
  assert.ok(!run.calls.some((c) => c.startsWith("npm")));
});

test("update downloads the release file, checks its sha256 and contents, installs the LOCAL file with npm, cleans up, then runs post-update", async () => {
  const { root, npmRoot, d } = pkgInstall();
  const bytes = Buffer.from("release-bytes");
  const fetchImpl = releaseFetch({ bytes, digest: SHA(bytes) });
  let installed = null;
  const run = fakeRun({
    "npm root -g": npmRoot,
    "tar -xzOf": (cmd, args) => ({ ok: true, code: 0, stderr: "", stdout: fs.readFileSync(args[1]).equals(bytes) ? JSON.stringify({ name: "mupot-seatlink", version: "0.2.1" }) : "{}" }),
    "npm install -g": (cmd, args) => ((installed = args[3]), { ok: true, code: 0, stdout: "", stderr: "" }),
  });
  const io = makeTestIo(["y"]);
  let post = null;
  const tmpRoot = path.join(d, "tmp");
  fs.mkdirSync(tmpRoot);
  const code = await update({ io, run, fetchImpl, current: "0.2.0", kind: "package", root, tmpRoot, postUpdate: async (from) => ((post = from), { ok: true }) });
  assert.equal(code, 0, io.text());
  assert.match(installed, /seatlink-update-[^/]+\/mupot-seatlink-0\.2\.1\.tgz$/, "a local file, never a git or URL spec");
  assert.ok(run.calls.some((c) => c.startsWith("npm install -g --ignore-scripts ")), "package scripts never run");
  assert.ok(!run.calls.some((c) => /github:|git\+|https?:\/\//.test(c)));
  assert.equal(post, "0.2.0");
  assert.deepEqual(fs.readdirSync(tmpRoot), [], "the download is removed afterwards");
  assert.match(io.text(), /checking its sha256/);
});

test("update refuses a download whose sha256 does not match, or that is not the expected package", async () => {
  const { root, npmRoot } = pkgInstall();
  let io = makeTestIo();
  let run = fakeRun({ "npm root -g": npmRoot });
  assert.equal(await update({ io, run, fetchImpl: releaseFetch({ digest: "b".repeat(64) }), current: "0.2.0", kind: "package", root, yes: true }), 1);
  assert.match(io.text(), /does not match the checksum/);
  assert.doesNotMatch(io.text(), /--file/, "no manual install suggestion without a checksum");
  assert.ok(!run.calls.some((c) => c.startsWith("npm install")));
  io = makeTestIo();
  run = fakeRun({ "npm root -g": npmRoot, "tar -xzOf": { stdout: JSON.stringify({ name: "mupot-seatlink", version: "6.6.6" }) } });
  assert.equal(await update({ io, run, fetchImpl: releaseFetch(), current: "0.2.0", kind: "package", root, yes: true }), 1);
  assert.match(io.text(), /not mupot-seatlink 0\.2\.1/);
  assert.ok(!run.calls.some((c) => c.startsWith("npm install")));
});

test("update refuses when npm would install somewhere else (another Node is active)", async () => {
  const io = makeTestIo();
  const run = fakeRun({ "npm root -g": { stdout: "/other/node_modules\n" } });
  assert.equal(await update({ io, run, fetchImpl: releaseFetch(), current: "0.2.0", kind: "package", root: "/opt/x/node_modules/mupot-seatlink", yes: true }), 1);
  assert.match(io.text(), /npm installs to/);
  assert.ok(!run.calls.some((c) => c.startsWith("npm install")));
});

test("update: a failed npm install leaves the running version alone and says so", async () => {
  const { root, npmRoot } = pkgInstall();
  const io = makeTestIo();
  const run = fakeRun({ "npm root -g": npmRoot, "tar -xzOf": { stdout: JSON.stringify({ name: "mupot-seatlink", version: "0.2.1" }) }, "npm install": { ok: false, code: 1, stderr: "npm error EACCES" } });
  let post = false;
  assert.equal(await update({ io, run, fetchImpl: releaseFetch(), current: "0.2.0", kind: "package", root, yes: true, postUpdate: async () => ((post = true), { ok: true }) }), 1);
  assert.match(io.text(), /may be unchanged or partly replaced/);
  assert.match(io.text(), /seatlink doctor/);
  assert.equal(post, false);
});

// The service manager positively says our job is not loaded.
const ABSENT_LINUX = { "systemctl --user show -p LoadState": { stdout: "not-found\n" } };
const ABSENT_MAC = { "launchctl print": { ok: false, code: 113, stderr: 'Bad request.\nCould not find service "com.mumega.mupot-seatlink" in domain for user gui: 501\n' } };
const RUNNING = { "systemctl --user is-active": { stdout: "active\n" } };
const LOADED_FROM = (file) => ({ "systemctl --user show -p LoadState": { stdout: "loaded\n" }, "systemctl --user show -p FragmentPath": { stdout: file + "\n" }, ...RUNNING });

const PATHS = { node: "/usr/bin/node", pluginDir: "/opt/sl/orca-plugin/mupot-seatlink", configFile: "/home/g/.config/orca-seatlink/fleets.json", env: {}, pathEnv: "/home/g/.config/orca/cli/bin:/usr/bin:/bin" };

test("systemd unit: absolute paths, quoted, % escaped, no secret, restarts only on failure", () => {
  const u = renderSystemdUnit({ ...PATHS, pluginDir: "/opt/50%/sl" });
  assert.match(u, /^ExecStart="\/usr\/bin\/node" "\/opt\/50%%\/sl\/run-headless\.mjs"$/m);
  assert.match(u, /^Environment="ORCA_SEATLINK_CONFIG=\/home\/g\/\.config\/orca-seatlink\/fleets\.json"$/m);
  assert.match(u, /^Restart=on-failure$/m);
  assert.doesNotMatch(u.split("\n").filter((l) => !l.startsWith("#")).join("\n"), /__|token|jwk/i);
});

test("launchd plist: the documented template, filled, with the orca CLI on PATH and the config named", () => {
  const p = renderLaunchdPlist({ ...PATHS, home: "/Users/g", pathEnv: "/Applications/Orca.app/x:/usr/bin" });
  assert.match(p, /<string>\/usr\/bin\/node<\/string>/);
  assert.match(p, /<string>\/opt\/sl\/orca-plugin\/mupot-seatlink\/run-headless\.mjs<\/string>/);
  assert.match(p, /<key>PATH<\/key>\s*<string>\/Applications\/Orca\.app\/x:\/usr\/bin<\/string>/);
  assert.match(p, /<key>ORCA_SEATLINK_CONFIG<\/key>\s*<string>\/home\/g\/\.config\/orca-seatlink\/fleets\.json<\/string>/);
  assert.match(p, /\/Users\/g\/Library\/Logs\/mupot-seatlink-headless\.err\.log/);
  assert.doesNotMatch(p.replace(/<!--[\s\S]*?-->/g, ""), /__/);
});

test("paths a service file cannot hold safely are refused", () => {
  assert.equal(checkPaths({ a: "/ok/path with space" }), null);
  for (const bad of ['/x"y', "/x\\y", "/x$y", "/x\ny", "/x`y"]) assert.match(checkPaths({ a: bad }), /cannot hold safely/);
});

test("service PATH puts the orca CLI first and keeps system dirs", () => {
  assert.equal(servicePath({ orcaCli: "/home/g/.config/orca/cli/bin/orca", node: "/usr/bin/node", platform: "linux" }), "/home/g/.config/orca/cli/bin:/usr/bin:/usr/local/bin:/bin");
  assert.equal(servicePath({ orcaCli: "orca", node: "/opt/homebrew/bin/node", platform: "darwin" }).split(":")[0], "/opt/homebrew/bin");
});

function linuxHome() {
  const home = tmp();
  fs.mkdirSync(path.join(home, ".config/systemd/user"), { recursive: true });
  return home;
}

test("install refuses while a hand-made orca-seatlink.service runs, and leaves it untouched", async () => {
  const home = linuxHome();
  const theirs = path.join(home, ".config/systemd/user/orca-seatlink.service");
  const text = "[Service]\nWorkingDirectory=/srv/seatlink-checkout/orca-plugin/mupot-seatlink\nExecStart=/usr/bin/node run-headless.mjs\n";
  fs.writeFileSync(theirs, text);
  const run = fakeRun({ ...ABSENT_LINUX, "systemctl --user is-active orca-seatlink.service": { stdout: "active\n" }, "systemctl --user is-enabled orca-seatlink.service": { stdout: "enabled\n" }, "pgrep": { stdout: "4242\n" } });
  const r = await installService({ platform: "linux", home, uid: 1000, ...PATHS, config: { serve: "headless", fleets: [] }, run });
  assert.equal(r.ok, false);
  assert.equal(r.code, "other_server");
  assert.match(r.what, /orca-seatlink\.service runs seatlink \(is-active: active \(exit 0\); is-enabled: enabled \(exit 0\)\)/);
  assert.match(r.what, /pid 4242/);
  assert.equal(fs.readFileSync(theirs, "utf8"), text);
  assert.ok(!fs.existsSync(path.join(home, ".config/systemd/user", UNIT_NAME)));
  assert.ok(!run.calls.some((c) => / (enable|disable|restart|stop|start|kill)( |$)/.test(c)), run.calls.join("\n"));
});

test("an inactive, disabled leftover unit is not a second server", async () => {
  const home = linuxHome();
  fs.writeFileSync(path.join(home, ".config/systemd/user/old-seatlink.service"), "ExecStart=node run-headless.mjs\n");
  const run = fakeRun({ "systemctl --user is-active old": { ok: false, code: 3, stdout: "inactive\n" }, "systemctl --user is-enabled old": { ok: false, code: 1, stdout: "disabled\n" }, pgrep: { ok: false, code: 1 } });
  assert.deepEqual(await findOtherServers({ platform: "linux", home, uid: 1000, run }), []);
});

test("install needs the config to say the service is the only server", async () => {
  const r = await installService({ platform: "linux", home: linuxHome(), uid: 1000, ...PATHS, config: { fleets: [] }, run: fakeRun() });
  assert.equal(r.code, "serve_not_set");
});

test("install (Linux) writes the unit, enables and restarts it; its own running pid is not 'another server'", async () => {
  const home = linuxHome();
  // With no file of ours, a running seatlink process is someone else's: refused.
  const before = await installService({ platform: "linux", home, uid: 1000, ...PATHS, config: { serve: "headless", fleets: [] }, run: fakeRun({ ...ABSENT_LINUX, "systemctl --user show -p MainPID": { stdout: "777\n" }, pgrep: { stdout: "777\n" } }) });
  assert.equal(before.code, "other_server");
  const run = fakeRun({ ...ABSENT_LINUX, "systemctl --user show -p MainPID": { stdout: "777\n" }, pgrep: { ok: false, code: 1 } });
  const r = await installService({ platform: "linux", home, uid: 1000, ...PATHS, config: { serve: "headless", fleets: [] }, run });
  // A re-install over our own file is allowed, and our own running pid is not "another server".
  const again = fakeRun({ ...LOADED_FROM(path.join(home, ".config/systemd/user", UNIT_NAME)), "systemctl --user show -p MainPID": { stdout: "777\n" }, pgrep: { stdout: "777\n" } });
  assert.equal((await installService({ platform: "linux", home, uid: 1000, ...PATHS, config: { serve: "headless", fleets: [] }, run: again })).ok, true);
  assert.equal(r.ok, true, JSON.stringify(r));
  const file = path.join(home, ".config/systemd/user", UNIT_NAME);
  assert.match(fs.readFileSync(file, "utf8"), /run-headless\.mjs/);
  assert.ok(run.calls.includes("systemctl --user daemon-reload"));
  assert.ok(run.calls.includes(`systemctl --user enable ${UNIT_NAME}`));
  assert.ok(run.calls.includes(`systemctl --user restart ${UNIT_NAME}`));
  const u = await uninstallService({ platform: "linux", home });
  assert.equal(u.installed, true);
  assert.ok(u.commands.includes(`systemctl --user disable --now ${UNIT_NAME}`));
  assert.ok(fs.existsSync(file), "uninstall stops and removes nothing itself");
});

test("install (macOS) bootstraps the LaunchAgent; status reads launchctl", async () => {
  const home = tmp();
  const installRun = fakeRun({ pgrep: { ok: false, code: 1 }, ...ABSENT_MAC });
  const r = await installService({ platform: "darwin", home, uid: 501, ...PATHS, config: { serve: "launchd", fleets: [] }, run: installRun });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.ok(fs.existsSync(path.join(home, "Library/LaunchAgents", `${LAUNCHD_LABEL}.plist`)));
  assert.ok(installRun.calls.some((c) => c.startsWith(`launchctl bootstrap gui/501 `)));
  const run = fakeRun({ pgrep: { ok: false, code: 1 }, "launchctl print": { stdout: "state = running\n\tpid = 99\n" } });
  const s = await serviceStatus({ platform: "darwin", home, uid: 501, run });
  assert.deepEqual([s.installed, s.running, s.pid], [true, true, "99"]);
});

test("cli: `seatlink service install` on a plugin-mode config changes nothing and refuses (the switch is the user's own steps)", async () => {
  const home = linuxHome();
  const cfg = path.join(home, ".config/orca-seatlink/fleets.json");
  fs.mkdirSync(path.dirname(cfg), { recursive: true });
  fs.writeFileSync(cfg, JSON.stringify({ fleets: [] }));
  const io = makeTestIo(["y"]);
  const run = fakeRun({ ...ABSENT_LINUX, pgrep: { ok: false, code: 1 }, "loginctl": { stdout: "no\n" } });
  const code = await main(["service", "install"], { io, run, platform: "linux", home, env: { HOME: home }, uid: 1000, node: "/usr/bin/node", pluginDir: "/opt/sl", orcaCli: "/usr/bin/orca", siblingConfig: NO_SIBLING });
  assert.equal(code, 1, io.text());
  assert.equal(fs.readFileSync(cfg, "utf8"), JSON.stringify({ fleets: [] }), "config untouched");
  assert.ok(!run.calls.some((c) => c.startsWith("systemctl")));
  // After the user adds the keys themselves, the same command installs.
  fs.writeFileSync(cfg, JSON.stringify({ serve: "headless", serve_lock: true, fleets: [] }));
  const io2 = makeTestIo();
  assert.equal(await main(["service", "install"], { io: io2, run, platform: "linux", home, env: { HOME: home }, uid: 1000, node: "/usr/bin/node", pluginDir: "/opt/sl", orcaCli: "/usr/bin/orca", siblingConfig: NO_SIBLING }), 0, io2.text());
  assert.match(io2.text(), /enable-linger/);
});

test("cli: unknown command and bad flags are usage errors (exit 2)", async () => {
  const io = makeTestIo();
  assert.equal(await main(["frobnicate"], { io }), 2);
  assert.match(io.text(), /Unknown command/);
  const io2 = makeTestIo();
  assert.equal(await main(["update", "--nope"], { io: io2 }), 2);
});

test("cli: config path names its source; version names the install kind", async () => {
  const home = tmp();
  const io = makeTestIo();
  await main(["config", "path"], { io, env: { ORCA_SEATLINK_CONFIG: "/tmp/x.json" }, home, siblingConfig: NO_SIBLING });
  assert.match(io.text(), /\/tmp\/x\.json/);
  assert.match(io.text(), /ORCA_SEATLINK_CONFIG/);
  const io2 = makeTestIo();
  await main(["version"], { io: io2 });
  const v = JSON.parse(fs.readFileSync(new URL("../orca-plugin.json", import.meta.url), "utf8")).version;
  assert.ok(io2.text().startsWith(`seatlink ${v} (`), io2.text());
  assert.match(io2.text(), /\((checkout|package): /);
});

test("update --file: needs the file's sha256 and checks it, then installs it with scripts off; no network", async () => {
  const { root, npmRoot, d } = pkgInstall();
  const tgz = path.join(d, "mupot-seatlink-0.2.1.tgz");
  fs.writeFileSync(tgz, "file-bytes");
  const sum = SHA(Buffer.from("file-bytes"));
  const run = () => fakeRun({ "tar -xzOf": { stdout: JSON.stringify({ name: "mupot-seatlink", version: "0.2.1" }) }, "npm root -g": npmRoot });
  const noNet = async () => {
    throw new Error("no network with --file");
  };
  let io = makeTestIo();
  let r = run();
  assert.equal(await update({ io, run: r, fetchImpl: noNet, current: "0.2.0", kind: "package", root, yes: true, file: tgz }), 1, "no sha256: refused");
  assert.match(io.text(), /needs the file's sha256/);
  io = makeTestIo();
  assert.equal(await update({ io, run: r, fetchImpl: noNet, current: "0.2.0", kind: "package", root, yes: true, file: tgz, sha256: "0".repeat(64) }), 1, "wrong sha256: refused");
  assert.match(io.text(), /does not match that sha256/);
  assert.ok(!r.calls.some((c) => c.startsWith("npm install")));
  io = makeTestIo();
  r = run();
  assert.equal(await update({ io, run: r, fetchImpl: noNet, current: "0.2.0", kind: "package", root, yes: true, file: tgz, sha256: sum.toUpperCase() }), 0, io.text());
  assert.ok(r.calls.includes(`npm install -g --ignore-scripts ${tgz}`));
  const io2 = makeTestIo();
  const run2 = fakeRun({ "tar -xzOf": { stdout: JSON.stringify({ name: "something-else", version: "9.9.9" }) } });
  assert.equal(await update({ io: io2, run: run2, fetchImpl: noNet, current: "0.2.0", kind: "package", root, yes: true, file: tgz, sha256: sum }), 1);
  assert.match(io2.text(), /not a seatlink release tarball/);
});

test("update refuses a release with no published sha256, and a download that redirects off GitHub", async () => {
  const { root, npmRoot } = pkgInstall();
  let io = makeTestIo();
  let run = fakeRun({ "npm root -g": npmRoot });
  const noDigest = async (url) => (url.includes("api.github.com") ? json([rel("0.2.1")]) : new Response("x"));
  assert.equal(await update({ io, run, fetchImpl: noDigest, current: "0.2.0", kind: "package", root, yes: true }), 1);
  assert.match(io.text(), /publishes no sha256/);
  assert.ok(!run.calls.some((c) => c.startsWith("npm install")));
  io = makeTestIo();
  run = fakeRun({ "npm root -g": npmRoot });
  assert.equal(await update({ io, run, fetchImpl: releaseFetch({ redirectTo: "https://evil.example/x.tgz" }), current: "0.2.0", kind: "package", root, yes: true }), 1);
  assert.match(io.text(), /outside GitHub's release downloads/);
  assert.ok(!run.calls.some((c) => c.startsWith("npm install")));
  // A redirect to GitHub's asset CDN is fine.
  io = makeTestIo();
  run = fakeRun({ "npm root -g": npmRoot, "tar -xzOf": { stdout: JSON.stringify({ name: "mupot-seatlink", version: "0.2.1" }) } });
  assert.equal(await update({ io, run, fetchImpl: releaseFetch({ redirectTo: "https://release-assets.githubusercontent.com/a/b?sig=1" }), current: "0.2.0", kind: "package", root, yes: true }), 0, io.text());
});


test("a same-name service seatlink did not write is never overwritten, restarted or removed", async () => {
  const home = linuxHome();
  const unit = path.join(home, ".config/systemd/user", UNIT_NAME);
  const theirs = "[Service]\nExecStart=/usr/bin/node /opt/hand/run-headless.mjs\n";
  fs.writeFileSync(unit, theirs);
  const run = fakeRun({ pgrep: { ok: false, code: 1 }, "systemctl --user is-active": { stdout: "active\n" } });
  const args = { platform: "linux", home, uid: 1000, run };
  const i = await installService({ ...args, ...PATHS, config: { serve: "headless", fleets: [] } });
  assert.equal(i.code, "foreign_service");
  assert.match(i.what, /did not write it/);
  const u = await uninstallService(args);
  assert.equal(u.code, "foreign_service");
  const r = await restartService(args);
  assert.equal(r.ok, false);
  assert.equal(fs.readFileSync(unit, "utf8"), theirs, "untouched");
  assert.ok(!run.calls.some((c) => / (enable|disable|restart|stop|start|daemon-reload)( |$)/.test(c)), run.calls.join("\n"));
  const st = await serviceStatus(args);
  assert.deepEqual([st.installed, st.owned], [true, false]);
  // The LaunchAgent rendered by hand from launchd/README.md has no marker either.
  const mac = tmp();
  const plist = path.join(mac, "Library/LaunchAgents", `${LAUNCHD_LABEL}.plist`);
  fs.mkdirSync(path.dirname(plist), { recursive: true });
  fs.writeFileSync(plist, fs.readFileSync(new URL("../launchd/com.mumega.mupot-seatlink.plist", import.meta.url), "utf8"));
  assert.equal((await installService({ platform: "darwin", home: mac, uid: 501, run, ...PATHS, config: { serve: "launchd", fleets: [] } })).code, "foreign_service");
  assert.equal((await uninstallService({ platform: "darwin", home: mac, uid: 501, run })).code, "foreign_service");
  assert.ok(fs.existsSync(plist));
});

test("uninstall stops nothing itself: it prints the exact commands for a service seatlink wrote", async () => {
  const home = linuxHome();
  const run = fakeRun({ ...ABSENT_LINUX, pgrep: { ok: false, code: 1 } });
  assert.equal((await installService({ platform: "linux", home, uid: 1000, ...PATHS, config: { serve: "headless", fleets: [] }, run })).ok, true);
  const unit = path.join(home, ".config/systemd/user", UNIT_NAME);
  const io = makeTestIo();
  const cli = fakeRun();
  assert.equal(await main(["service", "uninstall"], { io, run: cli, platform: "linux", home, env: { HOME: home }, uid: 1000, siblingConfig: NO_SIBLING }), 0);
  assert.match(io.text(), /run these yourself/);
  assert.match(io.text(), new RegExp(`systemctl --user disable --now ${UNIT_NAME.replace(".", "\\.")}`));
  assert.doesNotMatch(io.text(), /^\s*rm /m, "no generated rm command");
  assert.doesNotMatch(io.text(), /stopped and removed/);
  assert.deepEqual(cli.calls, [], "no command was run");
  assert.ok(fs.existsSync(unit));
  const mac = (await uninstallService({ platform: "darwin", home: tmp() }));
  assert.equal(mac.installed, false);
});

test("rendered service files carry the ownership marker; the shipped templates do not", () => {
  assert.match(renderSystemdUnit(PATHS), /^# seatlink-managed-by: seatlink service install\n/);
  assert.match(renderLaunchdPlist({ ...PATHS, home: "/Users/g" }), /<!-- seatlink-managed-by: seatlink service install -->\n<plist/);
  for (const t of ["../launchd/com.mumega.mupot-seatlink.plist", "../systemd/mupot-seatlink.service"]) assert.doesNotMatch(fs.readFileSync(new URL(t, import.meta.url), "utf8"), /seatlink-managed-by/);
});

test("a PATH entry a unit cannot hold safely is refused", async () => {
  const r = await installService({ platform: "linux", home: linuxHome(), uid: 1000, ...PATHS, orcaCli: "/opt/o$x/orca", config: { serve: "headless", fleets: [] }, run: fakeRun({ pgrep: { ok: false, code: 1 } }) });
  assert.equal(r.ok, false);
  assert.match(r.what, /cannot hold safely/);
});

test("install and restart change nothing unless the manager positively confirms our job is absent or loaded from our file", async () => {
  const home = linuxHome();
  const file = path.join(home, ".config/systemd/user", UNIT_NAME);
  const cfg = { serve: "headless", fleets: [] };
  const cases = [
    [{ "systemctl --user show -p LoadState": { stdout: "loaded\n" }, "systemctl --user show -p FragmentPath": { stdout: "/etc/elsewhere/mupot-seatlink.service\n" } }, /loaded from \/etc\/elsewhere/],
    [{ "systemctl --user show -p LoadState": { ok: false, code: "ETIMEDOUT", stderr: "" } }, /could not confirm/],
    [{ "systemctl --user show -p LoadState": { stdout: "masked\n" } }, /could not confirm/],
    [{ "systemctl --user show -p LoadState": { stdout: "\n" } }, /could not confirm/],
    [LOADED_FROM(file), /could not confirm/], // loaded from our path but no file of ours there
  ];
  for (const [table, re] of cases) {
    const run = fakeRun({ pgrep: { ok: false, code: 1 }, ...table });
    const r = await installService({ platform: "linux", home, uid: 1000, ...PATHS, config: cfg, run });
    assert.equal(r.code, "ownership_unconfirmed", JSON.stringify(table));
    assert.match(r.what, re);
    assert.ok(!fs.existsSync(file), "nothing written");
    assert.ok(!run.calls.some((c) => / (enable|restart|daemon-reload)( |$)/.test(c)));
  }
  // launchd: only the specific "could not find service" answer counts as not loaded.
  const mac = tmp();
  for (const table of [{ "launchctl print": { ok: false, code: 5, stderr: "Operation not permitted" } }, { "launchctl print": { ok: false, code: "ETIMEDOUT" } }, { "launchctl print": { stdout: "state = running\n\tpath = /Library/LaunchAgents/other.plist\n" } }]) {
    const run = fakeRun({ pgrep: { ok: false, code: 1 }, ...table });
    const r = await installService({ platform: "darwin", home: mac, uid: 501, ...PATHS, config: { serve: "launchd", fleets: [] }, run });
    assert.equal(r.code, "ownership_unconfirmed", JSON.stringify(table));
    assert.ok(!run.calls.some((c) => / (bootout|bootstrap|kickstart) /.test(c)));
  }
  // restart: same rule.
  assert.equal((await installService({ platform: "linux", home, uid: 1000, ...PATHS, config: cfg, run: fakeRun({ ...ABSENT_LINUX, pgrep: { ok: false, code: 1 } }) })).ok, true);
  const elsewhere = fakeRun({ "systemctl --user show -p LoadState": { stdout: "loaded\n" }, "systemctl --user show -p FragmentPath": { stdout: "/etc/x.service\n" } });
  const rr = await restartService({ platform: "linux", home, uid: 1000, run: elsewhere });
  assert.equal(rr.ok, false);
  assert.ok(!elsewhere.calls.some((c) => / restart /.test(c)));
  const ours = fakeRun(LOADED_FROM(file));
  assert.equal((await restartService({ platform: "linux", home, uid: 1000, run: ours })).ok, true);
  assert.ok(ours.calls.includes(`systemctl --user restart ${UNIT_NAME}`));
});

test("an orca found only through PATH is on the service's PATH too", { skip: process.platform === "win32" }, async () => {
  const home = linuxHome();
  const bin = path.join(home, "orca bin");
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, "orca"), "#!/bin/sh\n", { mode: 0o755 });
  const r = await installService({ platform: "linux", home, uid: 1000, ...PATHS, orcaCli: "orca", env: { PATH: `relative:${bin}:/usr/bin` }, config: { serve: "headless", fleets: [] }, run: fakeRun(ABSENT_LINUX) });
  assert.equal(r.ok, true, r.what);
  assert.match(fs.readFileSync(r.file, "utf8"), new RegExp(`Environment="PATH=${bin}:`));
});

// ── what the person's service file says stays ────────────────────────────────────────────────

const personUnit = (home, config) => {
  const file = path.join(home, ".config/systemd/user", UNIT_NAME);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `# seatlink-managed-by: seatlink service install\n[Unit]\nDescription=x\n\n[Service]\nEnvironment="ORCA_SEATLINK_CONFIG=${config}"\nEnvironment="PATH=/opt/my orca:/usr/bin"\nEnvironment="HTTPS_PROXY=http://proxy.invalid:3128" "MINE=1"\nEnvironmentFile=-%h/seatlink.env\nNice=5\nExecStart="/usr/bin/node" "/old/lib/node_modules/mupot-seatlink/run-headless.mjs"\n`);
  return file;
};
const headless = (name) => JSON.stringify({ config_version: 1, serve: "headless", serve_lock: true, mupot_api_url: "https://mupot.test", fleets: [], note: name });

test("an update writes the service file anew and keeps the config place and your own settings", async () => {
  const home = linuxHome();
  const mine = path.join(home, "mine.json");
  const usual = path.join(home, ".config/orca-seatlink/fleets.json");
  fs.writeFileSync(mine, headless("mine"));
  fs.mkdirSync(path.dirname(usual), { recursive: true });
  fs.writeFileSync(usual, headless("usual"));
  const unit = personUnit(home, mine);
  const io = makeTestIo();
  const active = { ...ABSENT_LINUX, ...RUNNING, "systemctl --user show -p LoadState": { stdout: "loaded\n" }, "systemctl --user show -p FragmentPath": { stdout: `${unit}\n` } };
  const code = await main(["_post-update", "--from", "0.2.6"], { io, home, env: { HOME: home }, platform: "linux", uid: 1000, sleep: async () => {}, run: fakeRun(active), node: "/usr/bin/node", orcaCli: "/usr/bin/orca", siblingConfig: NO_SIBLING });
  assert.equal(code, 0, io.text());
  const after = fs.readFileSync(unit, "utf8");
  assert.ok(after.includes(`Environment="ORCA_SEATLINK_CONFIG=${mine}"`), after);
  assert.doesNotMatch(after, /usual|orca-seatlink\/fleets\.json/);
  for (const line of ['Environment="HTTPS_PROXY=http://proxy.invalid:3128"', 'Environment="MINE=1"', "EnvironmentFile=-%h/seatlink.env", "Nice=5"]) assert.ok(after.split("\n").includes(line), `${line}\n${after}`);
  assert.equal(after.match(/^Environment="?PATH=/gm).length, 1);
  assert.match(after, /Environment="PATH=\/usr\/bin:.*\/opt\/my orca/);
  assert.match(after, /ExecStart="\/usr\/bin\/node" "(?!\/old)/);
  assert.equal(JSON.parse(fs.readFileSync(mine, "utf8")).note, "mine");
});

test("a LaunchAgent keeps your own variables and the config place", async () => {
  const home = tmp();
  const file = path.join(home, "Library/LaunchAgents", `${LAUNCHD_LABEL}.plist`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const old = renderLaunchdPlist({ node: "/usr/bin/node", pluginDir: "/old", home, configFile: "/mine & yours.json", pathEnv: "/opt/my/bin:/usr/bin" }).replace("<key>PATH</key>", "<key>MINE</key>\n    <string>a&amp;b</string>\n    <key>PATH</key>");
  fs.writeFileSync(file, old);
  const r = await installService({ platform: "darwin", home, uid: 501, ...PATHS, configFile: "/mine & yours.json", config: { serve: "headless", fleets: [] }, run: fakeRun({ "launchctl print": { ok: false, code: 113, stderr: "Could not find service" }, pgrep: { ok: false, code: 1 } }) });
  assert.equal(r.ok, true, r.what);
  const after = fs.readFileSync(file, "utf8");
  assert.match(after, /<key>MINE<\/key>\s*<string>a&amp;b<\/string>/);
  assert.match(after, /<key>ORCA_SEATLINK_CONFIG<\/key>\s*<string>\/mine &amp; yours\.json<\/string>/);
  assert.match(after, /\/opt\/my\/bin/);
});

// A unit whose PATH names a folder of the test's own, as a terminal inside Orca left it.
const orcaUnit = (home, pathDir, dropIn) => {
  const file = path.join(home, ".config/systemd/user", UNIT_NAME);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `# seatlink-managed-by: seatlink service install\n[Service]\nEnvironment="PATH=${dropIn ? "/usr/bin" : `${pathDir}:/usr/bin`}"\nExecStart="/usr/bin/node" "/old/lib/node_modules/mupot-seatlink/run-headless.mjs"\n`);
  if (dropIn) {
    fs.mkdirSync(`${file}.d`);
    fs.writeFileSync(path.join(`${file}.d`, "mine.conf"), `[Service]\nEnvironment="PATH=${pathDir}:/usr/bin"\n`);
  }
  return file;
};
const orcaFolder = (home) => {
  const dir = path.join(home, "orca bin");
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, "orca"), "#!/bin/sh\n", { mode: 0o755 });
  return dir;
};
const updateWithoutOrca = async (home, unit) => {
  const io = makeTestIo();
  const run = fakeRun(LOADED_FROM(unit));
  const code = await main(["_post-update", "--from", "0.2.6"], { io, home, env: { HOME: home, PATH: "/nonexistent" }, platform: "linux", uid: 1000, sleep: async () => {}, run, node: "/usr/bin/node", orcaCli: "orca", siblingConfig: NO_SIBLING });
  return { code, io, run };
};

for (const dropIn of [false, true]) {
  test(`an update from a terminal without orca keeps the folder the service ${dropIn ? "was given in a drop-in" : "knows"}`, { skip: process.platform === "win32" }, async () => {
    const home = linuxHome();
    const config = path.join(home, ".config/orca-seatlink/fleets.json");
    fs.mkdirSync(path.dirname(config), { recursive: true });
    fs.writeFileSync(config, headless("usual"));
    const dir = orcaFolder(home);
    const unit = orcaUnit(home, dir, dropIn);
    const r = await updateWithoutOrca(home, unit);
    assert.equal(r.code, 0, r.io.text());
    assert.ok(fs.readFileSync(unit, "utf8").includes(`Environment="PATH=${dir}:`), fs.readFileSync(unit, "utf8"));
  });
}

test("an update that finds orca nowhere says so, and leaves the service file as it is", async () => {
  const home = linuxHome();
  const config = path.join(home, ".config/orca-seatlink/fleets.json");
  fs.mkdirSync(path.dirname(config), { recursive: true });
  fs.writeFileSync(config, headless("usual"));
  const unit = orcaUnit(home, path.join(home, "gone"), false);
  const before = fs.readFileSync(unit, "utf8");
  const r = await updateWithoutOrca(home, unit);
  assert.equal(r.code, 1, r.io.text());
  assert.match(r.io.text(), /`orca` command was not found/);
  assert.match(r.io.text(), /seatlink service install` in a terminal inside Orca/);
  assert.equal(fs.readFileSync(unit, "utf8"), before);
  assert.equal(r.run.calls.some((c) => / (restart|daemon-reload|enable) /.test(`${c} `)), false, r.run.calls.join("\n"));
});

test("a relative folder on PATH is not where the service's orca comes from", { skip: process.platform === "win32" }, async () => {
  const home = linuxHome();
  const dir = orcaFolder(home);
  const later = path.join(home, "later");
  fs.mkdirSync(later);
  fs.writeFileSync(path.join(later, "orca"), "#!/bin/sh\n", { mode: 0o755 });
  const env = { PATH: `${path.relative(process.cwd(), dir)}:${later}` };
  const r = await installService({ platform: "linux", home, uid: 1000, ...PATHS, pathEnv: undefined, orcaCli: "orca", env, config: { serve: "headless", fleets: [] }, run: fakeRun(ABSENT_LINUX) });
  assert.equal(r.ok, true, r.what);
  assert.ok(fs.readFileSync(r.file, "utf8").includes(`Environment="PATH=${later}:`), fs.readFileSync(r.file, "utf8"));
});

// ── an old service file, written in ways seatlink never writes it ────────────────────────────

const REPO = path.join(import.meta.dirname, "..");
const unitOf = (home) => path.join(home, ".config/systemd/user", UNIT_NAME);
const usualConfig = (home) => {
  const config = path.join(home, ".config/orca-seatlink/fleets.json");
  fs.mkdirSync(path.dirname(config), { recursive: true });
  fs.writeFileSync(config, headless("usual"));
  return config;
};
// A unit of ours as 0.2.6 wrote it, then changed by the person.
const changedUnit = (home, change, mode) => {
  const text = renderSystemdUnit({ node: process.execPath, pluginDir: REPO, configFile: usualConfig(home), pathEnv: `${orcaFolder(home)}:/usr/bin:/bin` });
  fs.mkdirSync(path.dirname(unitOf(home)), { recursive: true });
  fs.writeFileSync(unitOf(home), change(text));
  if (mode) fs.chmodSync(unitOf(home), mode);
  return unitOf(home);
};
const again = async (home) => {
  const r = await updateWithoutOrca(home, unitOf(home));
  return { ...r, unit: fs.readFileSync(unitOf(home), "utf8") };
};
const settings = (text, key) => text.split("\n").filter((l) => new RegExp(`^${key}\\s*=`).test(l));
// What systemd-analyze says about our unit, and only that. It makes a socket below the runtime folder,
// whose path has a length limit, so it gets a short folder of its own.
const analyze = (file, home) => {
  const runtime = fs.mkdtempSync("/tmp/sl-");
  try {
    const r = spawnSync("systemd-analyze", ["--user", "--man=no", "--generators=no", "verify", file], { encoding: "utf8", env: { HOME: home, PATH: "/usr/bin:/bin", XDG_RUNTIME_DIR: runtime } });
    if (r.error) return null;
    return `${r.stderr}${r.stdout}`.split("\n").filter((l) => l.includes(path.basename(file)));
  } finally {
    fs.rmSync(runtime, { recursive: true, force: true });
  }
};

test("blanks around \"=\" in the old file do not give a setting twice", { skip: process.platform === "win32" }, async () => {
  const home = linuxHome();
  changedUnit(home, (t) => t.replace(/^(ExecStart|Restart|Environment|Type|WorkingDirectory)=/gm, "$1 = "));
  const r = await again(home);
  assert.equal(r.code, 0, r.io.text());
  for (const key of ["ExecStart", "Restart", "Type", "WorkingDirectory"]) assert.equal(settings(r.unit, key).length, 1, `${key}\n${r.unit}`);
  assert.equal(settings(r.unit, "Environment").length, 2, r.unit);
  assert.ok(r.unit.includes(`${home}/orca bin`), r.unit);
  const said = analyze(unitOf(home), home);
  if (said) assert.deepEqual(said, []);
});

test("the start command is read with blanks around \"=\" and with %h", () => {
  assert.equal(serviceProgram('[Service]\nExecStart = "/usr/bin/node" "/a/run-headless.mjs"\n'), "/a/run-headless.mjs");
  assert.equal(serviceProgram('[Service]\nExecStart="/usr/bin/node" "%h/a/run-headless.mjs"\n', "/home/p"), "/home/p/a/run-headless.mjs");
});

test("%h in the old file is the home folder, for the config place and for PATH", { skip: process.platform === "win32" }, async () => {
  const home = linuxHome();
  const mine = path.join(home, "mine.json");
  fs.writeFileSync(mine, headless("mine"));
  changedUnit(home, (t) => t.replace(/ORCA_SEATLINK_CONFIG=[^"]*/, "ORCA_SEATLINK_CONFIG=%h/mine.json").replace(/PATH=[^"]*/, "PATH=%h/orca bin:/usr/bin"));
  const r = await again(home);
  assert.equal(r.code, 0, r.io.text());
  assert.ok(r.unit.includes(`ORCA_SEATLINK_CONFIG=${mine}"`), r.unit);
  assert.ok(r.unit.includes(`${home}/orca bin:`), r.unit);
});

for (const [name, from, to] of [
  ["the config place", /ORCA_SEATLINK_CONFIG=[^"]*/, "ORCA_SEATLINK_CONFIG=%E/mine.json"],
  ["PATH", /PATH=/, "PATH=%S/bin:"],
]) {
  test(`another % word in ${name}: the file stays as it is`, async () => {
    const home = linuxHome();
    changedUnit(home, (t) => t.replace(from, to));
    const before = fs.readFileSync(unitOf(home), "utf8");
    const r = await again(home);
    assert.equal(r.code, 1, r.io.text());
    assert.match(r.io.text(), /%[ES].*left as it is/);
    assert.equal(r.unit, before);
    assert.equal(r.run.calls.some((c) => / (restart|daemon-reload|enable) /.test(`${c} `)), false);
  });
}

test("more than one After=, Wants= and WantedBy= of yours stay, also after a second update", async () => {
  const home = linuxHome();
  const mine = ["After=vpn.service", "After=proxy.service", "Wants=vpn.service", "Wants=proxy.service", "WantedBy=graphical-session.target"];
  changedUnit(home, (t) => t.replace("[Service]", `${mine.slice(0, 4).join("\n")}\n\n[Service]`).replace("WantedBy=default.target", `WantedBy=default.target\n${mine[4]}`));
  const first = await again(home);
  for (const line of mine) assert.ok(first.unit.split("\n").includes(line), `${line}\n${first.unit}`);
  assert.equal(settings(first.unit, "After").length, 3, first.unit);
  assert.equal((await again(home)).unit, first.unit);
});

const COPY = (file) => `${file}.before-${currentVersion()}`;

test("the old service file is copied beside the new one, no more readable, and said once", { skip: process.platform === "win32" }, async () => {
  const home = linuxHome();
  changedUnit(home, (t) => `${t}# mine\n`, 0o600);
  const before = fs.readFileSync(unitOf(home), "utf8");
  const first = await again(home);
  assert.equal(first.code, 0, first.io.text());
  assert.equal(fs.readFileSync(COPY(unitOf(home)), "utf8"), before);
  for (const file of [unitOf(home), COPY(unitOf(home))]) assert.equal(fs.statSync(file).mode & 0o777, 0o600, file);
  assert.equal(first.io.text().split(COPY(unitOf(home))).length, 2, first.io.text());
  const second = await again(home);
  assert.doesNotMatch(second.io.text(), /\.before-/);
  assert.equal(fs.readFileSync(COPY(unitOf(home)), "utf8"), before, "the first copy is the way back");
});

test("`seatlink service install` over an older file says where the copy is", async () => {
  const home = linuxHome();
  changedUnit(home, (t) => `${t}# mine\n`);
  const io = makeTestIo();
  const code = await main(["service", "install"], { io, home, env: { HOME: home }, platform: "linux", uid: 1000, run: fakeRun(LOADED_FROM(unitOf(home))), node: "/usr/bin/node", orcaCli: "/usr/bin/orca", siblingConfig: NO_SIBLING });
  assert.equal(code, 0, io.text());
  assert.ok(io.text().includes(COPY(unitOf(home))), io.text());
});

test("a LaunchAgent keeps your other keys, your log file and your interval, and is no more readable", { skip: process.platform === "win32" }, async () => {
  const home = tmp();
  const file = path.join(home, "Library/LaunchAgents", `${LAUNCHD_LABEL}.plist`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const mine = "<key>Nice</key>\n  <integer>5</integer>\n  <key>LimitLoadToSessionType</key>\n  <string>Aqua</string>\n  <key>SoftResourceLimits</key>\n  <dict>\n    <key>NumberOfFiles</key>\n    <integer>512</integer>\n  </dict>\n  <key>LowPriorityIO</key>\n  <true/>\n  <key>WatchPaths</key>\n  <array>\n    <string>/a</string>\n  </array>";
  const old = renderLaunchdPlist({ node: "/usr/bin/node", pluginDir: "/old", home, configFile: "/c.json", pathEnv: "/usr/bin" })
    .replace("<integer>30</integer>", `<integer>90</integer>\n  ${mine}`)
    .replace(/<string>[^<]*headless\.err\.log<\/string>/, "<string>/var/mine.log</string>");
  fs.writeFileSync(file, old);
  fs.chmodSync(file, 0o600);
  const go = () => installService({ platform: "darwin", home, uid: 501, ...PATHS, configFile: "/c.json", config: { serve: "headless", fleets: [] }, run: fakeRun({ "launchctl print": { ok: false, code: 113, stderr: "Could not find service" }, pgrep: { ok: false, code: 1 } }) });
  const r = await go();
  assert.equal(r.ok, true, r.what);
  const after = fs.readFileSync(file, "utf8");
  assert.ok(after.includes(mine.split("\n")[0]), after);
  for (const piece of ["<integer>5</integer>", "<string>Aqua</string>", "<integer>512</integer>", "<key>LowPriorityIO</key>", "<string>/a</string>", "<integer>90</integer>", "<string>/var/mine.log</string>"]) assert.ok(after.includes(piece), `${piece}\n${after}`);
  for (const key of ["Nice", "ThrottleInterval", "StandardErrorPath", "EnvironmentVariables", "KeepAlive", "Label"]) assert.equal(after.split(`<key>${key}</key>`).length, 2, `${key}\n${after}`);
  assert.doesNotMatch(after, /headless\.err\.log<|\/old\//);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(fs.readFileSync(COPY(file), "utf8"), old);
  assert.equal(r.copy, COPY(file));
  await go();
  assert.equal(fs.readFileSync(file, "utf8"), after, "a second update gives the same text");
});

test("a first installation without orca anywhere writes no service", { skip: process.platform === "win32" }, async () => {
  const home = linuxHome();
  const run = fakeRun(ABSENT_LINUX);
  const r = await installService({ platform: "linux", home, uid: 1000, ...PATHS, pathEnv: undefined, orcaCli: "orca", env: { PATH: "/nonexistent" }, config: { serve: "headless", fleets: [] }, run });
  assert.equal(r.ok, false);
  assert.match(r.what, /`orca` command was not found.*no background service was set up/);
  assert.match(r.todo, /inside Orca/);
  assert.equal(fs.existsSync(unitOf(home)), false);
});

test("the copy is made also when the new text is the old one: it is there whenever the file was written anew", async () => {
  const home = linuxHome();
  changedUnit(home, (t) => t);
  await again(home);
  const same = fs.readFileSync(unitOf(home), "utf8");
  fs.rmSync(COPY(unitOf(home)), { force: true });
  const r = await again(home);
  assert.equal(r.unit, same);
  assert.equal(fs.readFileSync(COPY(unitOf(home)), "utf8"), same);
});

// ── what the unit says, read as systemd reads it ─────────────────────────────────────────────

const ourConfig = (home, config, dropIn) => {
  const file = unitOf(home);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, renderSystemdUnit({ node: process.execPath, pluginDir: REPO, configFile: config, pathEnv: "/usr/bin:/bin" }));
  if (dropIn) {
    fs.mkdirSync(`${file}.d`, { recursive: true });
    fs.writeFileSync(path.join(`${file}.d`, "mine.conf"), `[Service]\n${dropIn}\n`);
  }
  return serviceConfigFile({ platform: "linux", home });
};

test("an apostrophe or a quote in the config path is read as it was written", { skip: process.platform === "win32" }, () => {
  const written = "/home/user/O'Brien/fleets.json";
  assert.equal(ourConfig(linuxHome(), written), written);
  // A person's drop-in: a quote of the other kind is a letter, and \" and \\ are read as systemd reads them.
  for (const [line, config] of [
    [`Environment='ORCA_SEATLINK_CONFIG=/home/user/a "b"/fleets.json'`, '/home/user/a "b"/fleets.json'],
    [String.raw`Environment="ORCA_SEATLINK_CONFIG=/home/user/a \"b\"/fleets.json"`, '/home/user/a "b"/fleets.json'],
    [String.raw`Environment="ORCA_SEATLINK_CONFIG=/home/user/a\\b/fleets.json"`, String.raw`/home/user/a\b/fleets.json`],
  ]) assert.equal(ourConfig(linuxHome(), "/a/fleets.json", line), config, line);
});

test("Environment= without a value in a drop-in clears what came before it", { skip: process.platform === "win32" }, () => {
  assert.equal(ourConfig(linuxHome(), "/a/fleets.json", 'Environment="PATH=/usr/bin"'), "/a/fleets.json");
  assert.equal(ourConfig(linuxHome(), "/a/fleets.json", 'Environment=\nEnvironment="PATH=/usr/bin"'), null);
});

test("a command's lines can be read while it still runs", async () => {
  let seen = "";
  let early = false;
  const done = runCommand(process.execPath, ["-e", "console.log('waiting'); setTimeout(() => {}, 1000)"], { onOutput: (c) => (seen += c) });
  setTimeout(() => (early = seen.includes("waiting")), 800);
  assert.equal((await done).ok, true);
  assert.equal(early, true, "seen before the command ended");
});

test("a closed pipe does not end a command that is starting the service", { skip: process.platform === "win32" }, async () => {
  const dir = tmp();
  const marker = path.join(dir, "ended-by-itself");
  const preload = path.join(dir, "preload.mjs");
  fs.writeFileSync(preload, `import fs from "node:fs";\nprocess.on("SIGINT", () => {});\nsetTimeout(() => {}, 300);\nprocess.on("beforeExit", () => fs.writeFileSync(${JSON.stringify(marker)}, "1"));\n`);
  const child = spawn(process.execPath, ["--import", preload, path.join(import.meta.dirname, "../cli/seatlink.mjs"), "help"], { stdio: ["ignore", "pipe", "ignore"] });
  child.stdout.destroy();
  await new Promise((r) => child.on("exit", r));
  assert.ok(fs.existsSync(marker), "the command went on to its own end");
});

test("systemctl restart may take as long as a service that still sends", async () => {
  const home = linuxHome();
  const unit = path.join(home, ".config/systemd/user", UNIT_NAME);
  const timeouts = [];
  const base = fakeRun({ ...ABSENT_LINUX, pgrep: { ok: false, code: 1 } });
  const run = (cmd, args, opts) => (args.includes("restart") && timeouts.push(opts?.timeoutMs), base(cmd, args));
  const r = await installService({ platform: "linux", home, uid: 1000, ...PATHS, config: { serve: "headless", fleets: [] }, run });
  assert.equal(r.ok, true, r.what);
  assert.ok(fs.existsSync(unit));
  assert.deepEqual(timeouts, [100_000]);
});
