// 0.2.0 packaging: config lookup, config versions, and that every 0.1.x config (the committed
// fleets.json) still loads exactly as before.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { resolveConfig, migrateConfig, parseConfig, userConfigFile, writeConfigFile, CONFIG_VERSION, ConfigError } from "../lib/config-file.mjs";
import { serveMode } from "../lib/serve-lock.mjs";

const ROOT = path.join(import.meta.dirname, "..");
// These need git (tracked files, npm pack). A copy of the folder outside git (test/kill-witness.py
// runs in one) skips them instead of failing for that reason.
const IN_REPO = (() => {
  try {
    execFileSync("git", ["rev-parse", "--is-inside-work-tree"], { cwd: ROOT, stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();
const repoOnly = { skip: IN_REPO ? false : "not inside the seatlink repo" };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "seatlink-cfg-"));

test("lookup: ORCA_SEATLINK_CONFIG wins, then the checkout's fleets.json, then ~/.config/orca-seatlink", () => {
  assert.deepEqual(resolveConfig({ env: { ORCA_SEATLINK_CONFIG: "/x/f.json" }, home: "/h", sibling: "/p/fleets.json", exists: () => true }), { file: "/x/f.json", source: "env" });
  assert.deepEqual(resolveConfig({ env: {}, home: "/h", sibling: "/p/fleets.json", exists: (f) => f === "/p/fleets.json" }), { file: "/p/fleets.json", source: "checkout" });
  assert.deepEqual(resolveConfig({ env: {}, home: "/h", sibling: "/p/fleets.json", exists: () => false }), { file: "/h/.config/orca-seatlink/fleets.json", source: "user" });
  assert.equal(userConfigFile({ XDG_CONFIG_HOME: "/xdg" }, "/h"), "/xdg/orca-seatlink/fleets.json");
  assert.equal(userConfigFile({ XDG_CONFIG_HOME: "relative" }, "/h"), "/h/.config/orca-seatlink/fleets.json", "a relative XDG path is ignored");
});

test("a checkout with its own fleets.json next to the plugin keeps reading it, unchanged", () => {
  const d = tmp();
  const sibling = path.join(d, "fleets.json");
  fs.writeFileSync(sibling, "{}");
  assert.deepEqual(resolveConfig({ env: {}, home: "/h", sibling }), { file: sibling, source: "checkout" });
});

test("no fleet data is committed: fleets.json is gitignored and only the generic example is tracked", repoOnly, () => {
  const tracked = execFileSync("git", ["ls-files", "."], { cwd: ROOT, encoding: "utf8" }).split("\n");
  assert.ok(!tracked.includes("fleets.json"));
  assert.ok(tracked.includes("fleets.example.json"));
  execFileSync("git", ["check-ignore", "-q", "fleets.json"], { cwd: ROOT });
  const ex = parseConfig(fs.readFileSync(path.join(ROOT, "fleets.example.json"), "utf8"), "example");
  assert.match(JSON.stringify(ex), /00000000-0000-4000-8000/, "placeholders only");
});

test("a version-1 config is returned as the very same object", () => {
  const same = { fleets: [] };
  assert.equal(migrateConfig(same), same);
});

test("a server-shaped 0.1.x config with every kind of fleet reads unchanged", () => {
  const legacy = {
    mupot_api_url: "https://mupot.mumega.com",
    mupot_tenant: "mumega",
    fleets: [
      { name: "server", auth_mode: "bearer", transport: "sse", host: "server", workspace: "/w", mode: "live", seats: [{ seat: "x", harness: "claude", cwd: "/w", mupot_agent_id: "11111111-1111-4111-8111-111111111111", mupot_token_file: "/t", enabled: false }] },
      { name: "server-channel", host: "server", mode: "live", transport: "channel", auth_mode: "oauth-harness", host_agent_id: "22222222-2222-4222-8222-222222222222", host_key_file: "/k.jwk", flight_reporting: true, flight_agent_id: "33333333-3333-4333-8333-333333333333",
        seats: [{ seat: "helper", harness: "claude", mupot_agent_id: "33333333-3333-4333-8333-333333333333", delivery_kind: "bot", bot_id: "44444444-4444-4444-8444-444444444444", bot_name: "helper", bot_mail_type: "handoff", inbox_mode: "attached", enabled: true }] },
    ],
  };
  assert.deepEqual(parseConfig(JSON.stringify(legacy), "f"), legacy);
});

test("config versions: 1 reads, a newer one is refused in plain words, junk is refused", () => {
  assert.deepEqual(parseConfig(JSON.stringify({ config_version: 1, fleets: [] }), "f"), { config_version: 1, fleets: [] });
  assert.throws(() => parseConfig(JSON.stringify({ config_version: CONFIG_VERSION + 1, fleets: [] }), "f"), (e) => e instanceof ConfigError && e.code === "config_too_new" && /seatlink update/.test(e.next));
  assert.throws(() => parseConfig(JSON.stringify({ config_version: "1", fleets: [] }), "f"), /whole number/);
  assert.throws(() => parseConfig("{nope", "f"), (e) => e.code === "config_malformed");
  assert.throws(() => parseConfig("[]", "f"), /not a JSON object/);
  assert.throws(() => parseConfig("{}", "f"), /missing fleets/);
});

test("state.mjs loadConfig goes through the version check (the service refuses a too-new config instead of misreading it)", async () => {
  const d = tmp();
  const f = path.join(d, "fleets.json");
  fs.writeFileSync(f, JSON.stringify({ config_version: 99, fleets: [] }));
  const { loadConfig } = await import("../lib/state.mjs");
  assert.throws(() => loadConfig(f), /newer seatlink/);
  fs.writeFileSync(f, JSON.stringify({ fleets: [] }));
  assert.deepEqual(loadConfig(f), { fleets: [] });
});

test("writeConfigFile: atomic, mode 600, keeps the previous file as .bak", () => {
  const d = tmp();
  const f = path.join(d, "sub", "fleets.json");
  writeConfigFile(f, { fleets: [], a: 1 });
  assert.equal(fs.statSync(f).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.dirname(f)).mode & 0o777, 0o700);
  writeConfigFile(f, { fleets: [], a: 2 });
  assert.equal(JSON.parse(fs.readFileSync(`${f}.bak`, "utf8")).a, 1);
  assert.equal(JSON.parse(fs.readFileSync(f, "utf8")).a, 2);
  assert.deepEqual(fs.readdirSync(path.dirname(f)).sort(), ["fleets.json", "fleets.json.bak"]);
});

test('"serve": "headless" means the same as "launchd": the plugin never serves', () => {
  assert.equal(serveMode({ serve: "headless" }), "launchd");
  assert.equal(serveMode({ serve: "launchd" }), "launchd");
  assert.equal(serveMode({}), "plugin");
  assert.equal(serveMode({ serve: "anything-else" }), "plugin");
});

test("versions agree: package.json, orca-plugin.json and the top CHANGELOG entry", repoOnly, () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  const plugin = JSON.parse(fs.readFileSync(path.join(ROOT, "orca-plugin.json"), "utf8"));
  const top = /^## \[(\d+\.\d+\.\d+)\]/m.exec(fs.readFileSync(path.join(ROOT, "CHANGELOG.md"), "utf8"))?.[1];
  assert.equal(plugin.version, pkg.version);
  assert.equal(top, pkg.version);
  // The by-hand lines in README, the REFERENCE title and the file kept by an update say the same number.
  for (const [file, pattern] of [["README.md", /(?:download\/v|mupot-seatlink-)(\d+\.\d+\.\d+)/g], ["REFERENCE.md", /^# .*`mumega\.mupot-seatlink` (\d+\.\d+\.\d+)\)/gm], ["CHANGELOG.md", /<name>\.before-(\d+\.\d+\.\d+)/g]]) {
    const found = [...fs.readFileSync(path.join(ROOT, file), "utf8").matchAll(pattern)].map((m) => m[1]);
    assert.ok(found.length, `${file} names the version`);
    assert.deepEqual([...new Set(found)], [pkg.version], file);
  }
  assert.equal(pkg.bin.seatlink, "cli/seatlink.mjs");
  assert.equal(pkg.license, "MIT");
  assert.match(fs.readFileSync(path.join(ROOT, "LICENSE"), "utf8"), /^MIT License\n\nCopyright \(c\) 2026 Mumega\n/);
  assert.equal(pkg.private, true, "never published to the npm registry by accident");
});

test("the package ships the CLI and the runner, and never a fleets.json, a test, a key or a token", repoOnly, () => {
  const out = JSON.parse(execFileSync("npm", ["pack", "--dry-run", "--json"], { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }));
  const files = (Array.isArray(out) ? out[0] : Object.values(out)[0]).files.map((f) => f.path);
  for (const need of ["cli/seatlink.mjs", "run-headless.mjs", "main.mjs", "orca-plugin.json", "systemd/mupot-seatlink.service", "launchd/com.mumega.mupot-seatlink.plist", "bin/fleet.mjs", "README.md", "REFERENCE.md", "CHANGELOG.md", "LICENSE", "package.json"]) {
    assert.ok(files.includes(need), `missing ${need}`);
  }
  assert.deepEqual(files.filter((f) => /fleets\.json|\/test\/|\.jwk$|\.token$/.test(f)), []);
  assert.ok(fs.statSync(path.join(ROOT, "cli/seatlink.mjs")).mode & 0o100, "the bin is executable");
});
