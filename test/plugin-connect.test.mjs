// orca-plugin.json `connect` command manifest and main.mjs `connect` command wiring:
// safe pairing flow (Code: XXXX-XXXX, verified no-query URL), single-server serve.lock invariant,
// and honest handback status. Own process because lib/state.mjs binds env paths on import.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seatlink-plugin-connect-"));
const home = path.join(dir, "home");
const stateDir = path.join(dir, "state");
const configFile = path.join(dir, "fleets.fixture.json");
fs.mkdirSync(home, { recursive: true });
fs.mkdirSync(stateDir, { recursive: true });
process.env.ORCA_SEATLINK_STATE = stateDir;
process.env.ORCA_SEATLINK_CONFIG = configFile;

const { SERVE_LOCK_FILE, currentBootId, processStartTime } = await import("../lib/serve-lock.mjs");
const { createHostKey, publicKeyX } = await import("../lib/setup/hostkey.mjs");
const { computerCode } = await import("../lib/approval-link.mjs");
const { approvalServer } = await import("./fixtures/approval-server.mjs");
const main = await import("../main.mjs");

const API = "https://pot.example";
const TENANT = "example-tenant";
const HOST_ID = "11111111-2222-4333-8444-555555555555";
const AGENT_ALPHA = "aaaaaaaa-0000-4000-8000-000000000001";
const NO_SIBLING = "/nonexistent/seatlink-plugin-connect/fleets.json";

const writeConfig = (c) => fs.writeFileSync(configFile, JSON.stringify({ fleets: [], stream_watch_ms: 0, serve_lock: true, mupot_api_url: API, mupot_tenant: TENANT, ...c }));
const jsonResp = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const fakeBotRun = (bots = [{ id: "bot-alpha", name: "Alpha", agent: "claude", paused: false }]) =>
  async (_cmd, args) => {
    if (args[0] === "bot" && args[1] === "list") {
      return { ok: true, code: 0, stdout: JSON.stringify({ ok: true, result: { bots } }), stderr: "" };
    }
    return { ok: true, code: 0, stdout: "", stderr: "" };
  };

async function activateWith(overrides = {}) {
  const commands = {};
  const notes = [];
  await main.default(
    {
      log() {},
      events: { on() {} },
      commands: { register: (id, fn) => { commands[id] = fn; } },
      host: { call: async (_m, arg) => { notes.push(arg); } },
    },
    {
      home,
      env: { HOME: home, ORCA_SEATLINK_CONFIG: configFile, ORCA_SEATLINK_STATE: stateDir },
      stateDir,
      siblingConfig: NO_SIBLING,
      hostName: "example-host",
      platform: "linux",
      orcaCli: "/usr/bin/orca",
      nodeVersion: "v22.14.0",
      ...overrides,
    },
  );
  return { commands, notes };
}

test("orca-plugin.json contributes `connect` command beside `status` without bumping version", () => {
  const root = path.join(import.meta.dirname, "..");
  const manifest = JSON.parse(fs.readFileSync(path.join(root, "orca-plugin.json"), "utf8"));
  const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  assert.equal(manifest.version, pkg.version);
  assert.deepEqual(manifest.contributes.commands, [
    { id: "status", title: "Mupot Seatlink: status", context: "global" },
    { id: "connect", title: "Mupot Seatlink: Connect this computer", context: "global" },
  ]);
});

test("main.mjs connect: shows Code: XXXX-XXXX and opens verified no-query URL (works in headless standby without starting a second server)", async () => {
  writeConfig({ serve: "headless" });
  const srv = approvalServer({ tenant: TENANT, publicOrigin: API });
  const opened = [];
  const { commands, notes } = await activateWith({
    run: fakeBotRun(),
    fetchImpl: srv.fetchImpl,
    openBrowser: async (url) => { opened.push(url); return { ok: true }; },
  });

  // In headless mode, plugin does not acquire serve.lock
  assert.equal(fs.existsSync(SERVE_LOCK_FILE), false);

  const res = await commands.connect();
  assert.equal(res.ok, true);
  assert.equal(res.status, "pending");
  const kf = path.join(home, ".config/orca-seatlink/host-key.jwk");
  const expectedCode = computerCode(TENANT, publicKeyX(kf));
  assert.equal(res.code, expectedCode);
  assert.equal(opened.length, 1);
  assert.equal(opened[0], res.url);
  assert.match(res.url, /^https:\/\/pot\.example\/computers\/approve\/creq_[0-9a-f]{32}$/);
  assert.ok(!res.url.includes("?") && !res.url.includes("#"));
  assert.equal(notes.length, 1);
  assert.match(notes[0].body, new RegExp(`Code: ${expectedCode}`));
  assert.ok(notes[0].body.includes(res.url));
  // Still never acquired serve.lock in headless mode
  assert.equal(fs.existsSync(SERVE_LOCK_FILE), false);
  await main.deactivate();
});

test("main.mjs connect: rejects query-string URL and code_mismatch without opening browser", async () => {
  writeConfig({ serve: "headless" });
  const kf = path.join(home, ".config/orca-seatlink/host-key.jwk");
  if (!fs.existsSync(kf)) createHostKey(kf);
  const x = publicKeyX(kf);
  const opened = [];

  const { commands, notes } = await activateWith({
    run: fakeBotRun(),
    fetchImpl: async (url) => {
      if (String(url).endsWith("/whoami")) return jsonResp(404, { error: "not_enrolled" });
      return jsonResp(200, {
        ok: true,
        request_id: "creq_0123456789abcdef0123456789abcdef",
        path: "/computers/approve/creq_0123456789abcdef0123456789abcdef",
        url: `${API}/computers/approve/creq_0123456789abcdef0123456789abcdef?company_slug=example`,
        code: computerCode(TENANT, x),
        expires_at: new Date(Date.now() + 3600_000).toISOString(),
        created: true,
      });
    },
    openBrowser: async (url) => { opened.push(url); return { ok: true }; },
  });

  const res = await commands.connect();
  assert.equal(res.ok, false);
  assert.equal(res.reason, "malformed");
  assert.equal(opened.length, 0, "query-string URL must never open browser");
  assert.ok(notes.length >= 1);
  assert.ok(!notes.at(-1).body.includes("company_slug"));
  await main.deactivate();

  // Also check code_mismatch in main.mjs connect
  const srvMismatch = approvalServer({ tenant: TENANT, publicOrigin: API, mismatchCode: "ZZZZ-ZZZZ" });
  const a2 = await activateWith({
    run: fakeBotRun(),
    fetchImpl: srvMismatch.fetchImpl,
    openBrowser: async (url) => { opened.push(url); return { ok: true }; },
  });
  const res2 = await a2.commands.connect();
  assert.equal(res2.ok, false);
  assert.equal(res2.reason, "code_mismatch");
  assert.equal(opened.length, 0, "code_mismatch must never open browser");
  assert.match(a2.notes.at(-1).body, /not the one seatlink worked out/);
  await main.deactivate();
});

test("main.mjs connect: honors single-server serve.lock invariant when a live headless daemon holds the lock in plugin mode", async () => {
  writeConfig({ serve: undefined });
  fs.writeFileSync(
    SERVE_LOCK_FILE,
    JSON.stringify({ token: "headless-tok", pid: process.ppid, role: "headless", bootId: currentBootId(), startTime: processStartTime(process.ppid) }) + "\n",
    { mode: 0o600 },
  );
  const before = fs.readFileSync(SERVE_LOCK_FILE, "utf8");
  const opened = [];
  let fetched = 0;

  const { commands, notes } = await activateWith({
    run: fakeBotRun(),
    fetchImpl: async () => { fetched++; throw new Error("must not call network when refused"); },
    openBrowser: async (url) => { opened.push(url); return { ok: true }; },
  });

  const res = await commands.connect();
  assert.equal(res.ok, false);
  assert.equal(res.reason, "serve_lock_held");
  assert.equal(fetched, 0);
  assert.equal(opened.length, 0);
  assert.match(notes.at(-1).body, /serve\.lock/);
  assert.equal(fs.readFileSync(SERVE_LOCK_FILE, "utf8"), before, "live headless serve.lock untouched");

  await main.deactivate();
  fs.unlinkSync(SERVE_LOCK_FILE);
});

test("main.mjs connect: already approved computer reports honest handback status (off vs on)", async () => {
  writeConfig({ serve: "headless" });
  const kf = path.join(home, ".config/orca-seatlink/host-key.jwk");
  if (!fs.existsSync(kf)) createHostKey(kf);
  const x = publicKeyX(kf);

  // handback: false -> honestly reports wake-only pairing
  const srvOff = approvalServer({ tenant: TENANT, publicOrigin: API, registered: { [x]: HOST_ID } });
  srvOff.whoami.grant(HOST_ID, { agent_id: AGENT_ALPHA, slug: "alpha", name: "Alpha", runtime: "claude", orca_bot_id: "bot-alpha", handback: false });
  const a1 = await activateWith({ run: fakeBotRun(), fetchImpl: srvOff.fetchImpl });
  const r1 = await a1.commands.connect();
  assert.equal(r1.ok, true);
  assert.equal(r1.status, "approved");
  assert.equal(r1.handback, "off");
  assert.match(a1.notes.at(-1).body, /Task handback: off \(wake-only pairing\)/);
  assert.match(a1.notes.at(-1).body, /\/settings\/host-handback\/<company>/);
  assert.match(a1.notes.at(-1).body, /flight_control = 1/);
  await main.deactivate();

  // handback: true -> reports on
  const srvOn = approvalServer({ tenant: TENANT, publicOrigin: API, registered: { [x]: HOST_ID } });
  srvOn.whoami.grant(HOST_ID, { agent_id: AGENT_ALPHA, slug: "alpha", name: "Alpha", runtime: "claude", orca_bot_id: "bot-alpha", handback: true });
  const a2 = await activateWith({ run: fakeBotRun(), fetchImpl: srvOn.fetchImpl });
  const r2 = await a2.commands.connect();
  assert.equal(r2.ok, true);
  assert.equal(r2.status, "approved");
  assert.equal(r2.handback, "on");
  assert.match(a2.notes.at(-1).body, /Task handback: on/);
  await main.deactivate();
});
