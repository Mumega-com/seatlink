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
const AGENT_BETA = "aaaaaaaa-0000-4000-8000-000000000002";
const NO_SIBLING = "/nonexistent/seatlink-plugin-connect/fleets.json";

const writeConfig = (c) => fs.writeFileSync(configFile, JSON.stringify({ fleets: [], stream_watch_ms: 0, serve_lock: true, mupot_api_url: API, mupot_tenant: TENANT, ...c }));
const jsonResp = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const fakeBotRun = (bots = [{ id: "bot-alpha", name: "Alpha", agent: "claude", paused: false }]) =>
  async (cmd, args) => {
    if (args.at(-1) === "--help") return { ok: true, code: 0, stdout: "Usage: orca bot list [--json]", stderr: "" };
    if (args[0] === "bot" && args[1] === "list") {
      return { ok: true, code: 0, stdout: JSON.stringify({ ok: true, result: { bots } }), stderr: "" };
    }
    if (cmd === "pgrep") return { ok: false, code: 1, stdout: "", stderr: "" };
    return { ok: true, code: 0, stdout: "", stderr: "" };
  };

const fakeOrca = {
  listTerminals: async () => [],
  sendPrompt: async () => ({ accepted: true }),
  isIdle: async () => true,
  send: async () => ({ ok: true }),
};
class FakeWs {
  addEventListener() {}
  send() {}
  close() {}
}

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
      orca: fakeOrca,
      WebSocketImpl: FakeWs,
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
  assert.doesNotMatch(a1.notes.at(-1).body, /<company>/);
  assert.match(a1.notes.at(-1).body, /flight_control = 1/);
  await main.deactivate();

  // handback: true -> reports on
  const srvOn = approvalServer({ tenant: TENANT, publicOrigin: API, registered: { [x]: HOST_ID } });
  srvOn.whoami.grant(HOST_ID, { agent_id: AGENT_ALPHA, slug: "alpha", name: "Alpha", runtime: "claude", orca_bot_id: "bot-alpha", handback: true });
  const a2 = await activateWith({ run: fakeBotRun(), fetchImpl: srvOn.fetchImpl });
  const r2 = await a2.commands.connect();
  assert.equal(r2.ok, true);
  assert.equal(r2.status, "approved");
  assert.equal(r2.mode, "headless");
  assert.equal(r2.serving, false, "headless mode stays idle in plugin");
  assert.equal(r2.handback, "on");
  assert.match(a2.notes.at(-1).body, /Task handback: on/);
  assert.match(a2.notes.at(-1).body, /background service/);
  await main.deactivate();
});

test("main.mjs connect (fresh plugin install): pending never claims connected; once approved persists fleets.json and activates in-process serving", async () => {
  // Fresh install: remove fleets.json and host-key.jwk completely.
  if (fs.existsSync(configFile)) fs.unlinkSync(configFile);
  const kf = path.join(home, ".config/orca-seatlink/host-key.jwk");
  if (fs.existsSync(kf)) fs.unlinkSync(kf);

  const srv = approvalServer({ tenant: TENANT, publicOrigin: API, allowAddBots: true });
  const fetchImpl = async (url, init) => {
    if (String(url).endsWith("/api/fleet/events/ticket")) {
      const b = JSON.parse(init.body);
      return jsonResp(200, { ok: true, ticket: "tk-test", agents: b.agents, refused: [] });
    }
    return srv.fetchImpl(url, init);
  };
  const opened = [];
  const { commands, notes } = await activateWith({
    run: fakeBotRun(),
    fetchImpl,
    openBrowser: async (url) => { opened.push(url); return { ok: true }; },
  });

  // Step 1: Not yet approved -> pending, NOT saved, NOT serving, explicit instruction to run Connect again
  const pendingRes = await commands.connect({ url: API, tenant: TENANT });
  assert.equal(pendingRes.ok, true);
  assert.equal(pendingRes.status, "pending");
  assert.equal(pendingRes.saved, false);
  assert.equal(pendingRes.serving, false);
  assert.equal(opened.length, 1);
  assert.equal(fs.existsSync(configFile), false, "pending connect does not persist unapproved config");
  assert.match(notes.at(-1).body, /Approval is pending/);
  assert.match(notes.at(-1).body, /run "Mupot Seatlink: Connect this computer" again/);
  assert.deepEqual(await commands.status(), [], "plugin is not falsely serving while pending");

  // Step 2: Approve in mupot, then run Connect again -> persists plugin config and starts serving immediately!
  const x = publicKeyX(kf);
  srv.register(x, HOST_ID);
  srv.whoami.grant(HOST_ID, {
    agent_id: AGENT_ALPHA,
    slug: "alpha",
    name: "Alpha",
    runtime: "claude",
    orca_bot_id: "bot-alpha",
    handback: false,
  });

  const approvedRes = await commands.connect({ url: API, tenant: TENANT });
  assert.equal(approvedRes.ok, true);
  assert.equal(approvedRes.status, "approved");
  assert.equal(approvedRes.mode, "plugin");
  assert.equal(approvedRes.saved, true);
  assert.equal(approvedRes.serving, true);
  assert.deepEqual(approvedRes.seats, ["Alpha"]);
  assert.equal(approvedRes.handback, "off");

  // Persisted fleets.json has no serve: "headless", has serve_lock: true, and maps Alpha
  assert.equal(fs.existsSync(configFile), true);
  const savedCfg = JSON.parse(fs.readFileSync(configFile, "utf8"));
  assert.equal(savedCfg.serve, undefined, "plugin mode omits serve: headless");
  assert.equal(savedCfg.serve_lock, true);
  assert.equal(savedCfg.fleets[0].host_agent_id, HOST_ID);
  assert.deepEqual(savedCfg.fleets[0].seats.map((s) => [s.bot_id, s.mupot_agent_id, s.enabled]), [["bot-alpha", AGENT_ALPHA, true]]);

  // Plugin service is now actively serving Alpha and holds serve.lock as orca-plugin
  const rows = await commands.status();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].seat, "alpha");
  const lockBody = JSON.parse(fs.readFileSync(SERVE_LOCK_FILE, "utf8"));
  assert.equal(lockBody.role, "orca-plugin");

  await main.deactivate();
  assert.equal(fs.existsSync(SERVE_LOCK_FILE), false);
});

test("main.mjs connect: surfaces addBotsNote on 409 already_enrolled and guards non-string opts without throwing", async () => {
  writeConfig({ serve: "headless" });
  const kf = path.join(home, ".config/orca-seatlink/host-key.jwk");
  if (!fs.existsSync(kf)) createHostKey(kf);
  const x = publicKeyX(kf);
  // Older pot with allowAddBots: false returns 409 already_enrolled for extra local bot Beta
  const srv = approvalServer({ tenant: TENANT, publicOrigin: API, registered: { [x]: HOST_ID }, allowAddBots: false });
  srv.whoami.grant(HOST_ID, { agent_id: AGENT_ALPHA, slug: "alpha", name: "Alpha", runtime: "claude", orca_bot_id: "bot-alpha", handback: false });

  const twoBots = [
    { id: "bot-alpha", name: "Alpha", agent: "claude", paused: false },
    { id: "bot-beta", name: "Beta", agent: "codex", paused: false },
  ];
  const { commands, notes } = await activateWith({ run: fakeBotRun(twoBots), fetchImpl: srv.fetchImpl });

  const res = await commands.connect();
  assert.equal(res.ok, true);
  assert.match(res.addBotsNote ?? "", /409 already_enrolled/);
  assert.match(notes.at(-1).body, /409 already_enrolled/);

  // Non-string opts.url / opts.tenant fail cleanly instead of throwing TypeError
  const bad = await commands.connect({ url: 42, tenant: null });
  assert.equal(bad.ok, false);
  assert.equal(bad.reason, "bad_address");
  await main.deactivate();
});

test("main.mjs reloadInPlace drain: deactivate()/retire() awaits in-flight reload stop() before releasing serve.lock", async () => {
  writeConfig({ serve: undefined, serve_lock: true });
  const kf = path.join(home, ".config/orca-seatlink/host-key.jwk");
  if (!fs.existsSync(kf)) createHostKey(kf);
  const x = publicKeyX(kf);
  const srv = approvalServer({ tenant: TENANT, publicOrigin: API, registered: { [x]: HOST_ID } });
  srv.whoami.grant(HOST_ID, { agent_id: AGENT_ALPHA, slug: "alpha", name: "Alpha", runtime: "claude", orca_bot_id: "bot-alpha", handback: false });
  const fetchImpl = async (url, init) => {
    if (String(url).endsWith("/api/fleet/events/ticket")) {
      const b = JSON.parse(init.body);
      return jsonResp(200, { ok: true, ticket: "tk-test", agents: b.agents, refused: [] });
    }
    return srv.fetchImpl(url, init);
  };

  const { commands } = await activateWith({ run: fakeBotRun(), fetchImpl });
  assert.equal(fs.existsSync(SERVE_LOCK_FILE), true, "initial activation holds serve.lock");

  const REALM = globalThis[Symbol.for("mupot-seatlink.activation")];
  const act = REALM.current;
  assert.ok(act?.service, "initial activation is serving");

  // Hold the existing service's stop() open to simulate an in-flight send draining during reload.
  let stopEntered;
  const enteredPromise = new Promise((r) => { stopEntered = r; });
  let releaseStop;
  const stopGate = new Promise((r) => { releaseStop = r; });
  const realStop = act.service.stop.bind(act.service);
  act.service.stop = async () => {
    stopEntered();
    await stopGate;
    return realStop();
  };

  // Start connect() which persists config and enters reloadInPlace() -> awaits act.service.stop().
  const connectPromise = commands.connect({ url: API, tenant: TENANT });
  await enteredPromise;

  // Now deactivate() while reloadInPlace's stop() is still draining.
  let deactSettled = false;
  const deactPromise = main.deactivate().then(() => { deactSettled = true; });
  await new Promise((r) => setTimeout(r, 40));

  assert.equal(deactSettled, false, "deactivate() must wait for in-flight reload stop() drain");
  assert.equal(fs.existsSync(SERVE_LOCK_FILE), true, "serve.lock must remain held until reload stop() drain completes");

  // Finish the drain -> both deactivate() and connect() settle cleanly, and serve.lock is released.
  releaseStop();
  const [connectRes] = await Promise.all([connectPromise, deactPromise]);
  assert.equal(deactSettled, true);
  assert.equal(connectRes.serving, false, "retired activation must not restart after reload drain");
  assert.equal(fs.existsSync(SERVE_LOCK_FILE), false, "serve.lock released only after reload drain finished");
});

test("main.mjs connect re-reads fleets.json after async plugin checks: preserves concurrent enabled:false and fails closed on corrupt or repointed config", async () => {
  const kf = path.join(home, ".config/orca-seatlink/host-key.jwk");
  if (!fs.existsSync(kf)) createHostKey(kf);
  const x = publicKeyX(kf);
  const twoBots = [
    { id: "bot-alpha", name: "Alpha", agent: "claude", paused: false },
    { id: "bot-beta", name: "Beta", agent: "codex", paused: false },
  ];
  const makeSrv = () => {
    const srv = approvalServer({ tenant: TENANT, publicOrigin: API, registered: { [x]: HOST_ID } });
    srv.whoami.grant(HOST_ID, { agent_id: AGENT_ALPHA, slug: "alpha", name: "Alpha", runtime: "claude", orca_bot_id: "bot-alpha", handback: false });
    srv.whoami.grant(HOST_ID, { agent_id: AGENT_BETA, slug: "beta", name: "Beta", runtime: "codex", orca_bot_id: "bot-beta", handback: false });
    const fetchImpl = async (url, init) => {
      if (String(url).endsWith("/api/fleet/events/ticket")) {
        const b = JSON.parse(init.body);
        return jsonResp(200, { ok: true, ticket: "tk-test", agents: b.agents, refused: [] });
      }
      return srv.fetchImpl(url, init);
    };
    return { srv, fetchImpl };
  };
  const notInstalled = { installed: false, owned: false, running: false, enabled: false, state: "stopped", pid: null, file: null };

  // Case A: concurrent enabled:false seat disable saved during async plugin checks is preserved
  {
    writeConfig({ serve: undefined, serve_lock: true });
    const { fetchImpl } = makeSrv();
    const { commands } = await activateWith({
      run: fakeBotRun(twoBots),
      fetchImpl,
      serviceStatus: async () => {
        // Simulate concurrent user edit disabling Beta while checkPluginModeBlockers runs
        fs.writeFileSync(
          configFile,
          JSON.stringify({
            config_version: 1,
            serve_lock: true,
            mupot_api_url: API,
            mupot_tenant: TENANT,
            fleets: [{
              name: "seatlink-example-host",
              managed_by: "seatlink init",
              host: "example-host",
              mode: "live",
              transport: "channel",
              auth_mode: "oauth-harness",
              host_agent_id: HOST_ID,
              host_key_file: kf,
              seats: [
                { seat: "beta", harness: "codex", mupot_agent_id: AGENT_BETA, delivery_kind: "bot", bot_id: "bot-beta", bot_name: "Beta", enabled: false },
              ],
            }],
          }),
          { mode: 0o600 },
        );
        return notInstalled;
      },
    });

    const res = await commands.connect({ url: API, tenant: TENANT });
    assert.equal(res.ok, true);
    assert.equal(res.saved, true);
    assert.equal(res.serving, true);
    assert.deepEqual(res.seats, ["Alpha"], "concurrently disabled Beta must not be activated");
    const saved = JSON.parse(fs.readFileSync(configFile, "utf8"));
    const betaSeat = saved.fleets[0].seats.find((s) => s.bot_id === "bot-beta");
    const alphaSeat = saved.fleets[0].seats.find((s) => s.bot_id === "bot-alpha");
    assert.equal(alphaSeat?.enabled, true);
    assert.equal(betaSeat?.enabled, false, "concurrent enabled:false seat disable preserved");
    await main.deactivate();
  }

  // Case B: corrupt/unparseable JSON written during async plugin checks fails closed without overwriting
  {
    writeConfig({ serve: undefined, serve_lock: true });
    const { fetchImpl } = makeSrv();
    const corrupt = "{ broken json written mid-check";
    const { commands, notes } = await activateWith({
      run: fakeBotRun(twoBots),
      fetchImpl,
      serviceStatus: async () => {
        fs.writeFileSync(configFile, corrupt, { mode: 0o600 });
        return notInstalled;
      },
    });

    const res = await commands.connect({ url: API, tenant: TENANT });
    assert.equal(res.ok, false);
    assert.equal(res.reason, "config_unreadable");
    assert.equal(res.saved, false);
    assert.equal(res.serving, false);
    assert.equal(fs.readFileSync(configFile, "utf8"), corrupt, "corrupt config must not be overwritten");
    assert.match(notes.at(-1).body, /cannot be read/);
    await main.deactivate();
  }

  // Case C: concurrent repoint to another pot during async plugin checks fails closed without overwriting
  {
    writeConfig({ serve: undefined, serve_lock: true });
    const { fetchImpl } = makeSrv();
    const repointed = JSON.stringify({
      config_version: 1,
      serve_lock: true,
      mupot_api_url: "https://other.example",
      mupot_tenant: "other-tenant",
      fleets: [],
    });
    const { commands, notes } = await activateWith({
      run: fakeBotRun(twoBots),
      fetchImpl,
      serviceStatus: async () => {
        fs.writeFileSync(configFile, repointed, { mode: 0o600 });
        return notInstalled;
      },
    });

    const res = await commands.connect({ url: API, tenant: TENANT });
    assert.equal(res.ok, false);
    assert.equal(res.reason, "config_changed");
    assert.equal(res.saved, false);
    assert.equal(res.serving, false);
    assert.equal(fs.readFileSync(configFile, "utf8"), repointed, "repointed config must not be overwritten");
    assert.match(notes.at(-1).body, /changed to https:\/\/other\.example/);
    await main.deactivate();
  }

  // Case D: concurrent switch to serve: "headless" during async plugin checks fails closed
  {
    writeConfig({ serve: undefined, serve_lock: true });
    const { fetchImpl } = makeSrv();
    const headlessCfg = JSON.stringify({
      config_version: 1,
      serve: "headless",
      serve_lock: true,
      mupot_api_url: API,
      mupot_tenant: TENANT,
      fleets: [],
    });
    const { commands } = await activateWith({
      run: fakeBotRun(twoBots),
      fetchImpl,
      serviceStatus: async () => {
        fs.writeFileSync(configFile, headlessCfg, { mode: 0o600 });
        return notInstalled;
      },
    });

    const res = await commands.connect({ url: API, tenant: TENANT });
    assert.equal(res.ok, false);
    assert.equal(res.reason, "config_changed");
    assert.equal(res.saved, false);
    assert.equal(fs.readFileSync(configFile, "utf8"), headlessCfg, "headless config must not be overwritten");
    await main.deactivate();
  }
});

test("main.mjs reloadInPlace returns immediately for superseded/retired activation without circular await", async () => {
  writeConfig({ serve: undefined, serve_lock: true });
  const kf = path.join(home, ".config/orca-seatlink/host-key.jwk");
  if (!fs.existsSync(kf)) createHostKey(kf);
  const x = publicKeyX(kf);
  const srv = approvalServer({ tenant: TENANT, publicOrigin: API, registered: { [x]: HOST_ID } });
  srv.whoami.grant(HOST_ID, { agent_id: AGENT_ALPHA, slug: "alpha", name: "Alpha", runtime: "claude", orca_bot_id: "bot-alpha", handback: false });
  const fetchImpl = async (url, init) => {
    if (String(url).endsWith("/api/fleet/events/ticket")) {
      const b = JSON.parse(init.body);
      return jsonResp(200, { ok: true, ticket: "tk-test", agents: b.agents, refused: [] });
    }
    return srv.fetchImpl(url, init);
  };
  const notInstalled = { installed: false, owned: false, running: false, enabled: false, state: "stopped", pid: null, file: null };

  // 1. Activate act0 and hold its stop() behind gate0 so subsequent activations queue behind it.
  await activateWith({ run: fakeBotRun(), fetchImpl });
  const REALM = globalThis[Symbol.for("mupot-seatlink.activation")];
  const act0 = REALM.current;
  assert.ok(act0?.service, "act0 is serving");

  let releaseGate0;
  const gate0 = new Promise((r) => { releaseGate0 = r; });
  const realStop0 = act0.service.stop.bind(act0.service);
  act0.service.stop = async () => {
    await gate0;
    return realStop0();
  };

  // 2. Activate act1 (queued behind act0.retire()) and start its connect() paused in serviceStatus.
  let enteredCheck1;
  const check1Entered = new Promise((r) => { enteredCheck1 = r; });
  let releaseCheck1;
  const check1Gate = new Promise((r) => { releaseCheck1 = r; });

  const a1 = await activateWith({
    run: fakeBotRun(),
    fetchImpl,
    serviceStatus: async () => {
      enteredCheck1();
      await check1Gate;
      return notInstalled;
    },
  });
  const act1 = REALM.current;
  assert.notEqual(act1, act0);

  const connect1Promise = a1.commands.connect({ url: API, tenant: TENANT });
  await check1Entered;

  // 3. Supersede act1 with act2 BEFORE act0's drain finishes.
  // Now REALM.current === act2 and REALM.tail === act2.chained (which awaits act1.retire()).
  await activateWith({ run: fakeBotRun(), fetchImpl });
  const act2 = REALM.current;
  assert.notEqual(act2, act1);

  // 4. Resume act1's connect(): it calls reloadInPlace() while superseded.
  // Must return immediately without chaining onto REALM.tail or setting act1.reloadDrain (which would deadlock!).
  releaseCheck1();
  const res1 = await Promise.race([
    connect1Promise,
    new Promise((_, rej) => setTimeout(() => rej(new Error("superseded reloadInPlace deadlocked")), 2_000)),
  ]);
  assert.equal(res1.ok, false);
  assert.equal(res1.reason, "plugin_start_failed");
  assert.equal(res1.serving, false);

  // 5. Release gate0: act0 retires -> act1 retires -> act2 starts cleanly with zero circular await.
  releaseGate0();
  await Promise.race([
    REALM.tail,
    new Promise((_, rej) => setTimeout(() => rej(new Error("REALM.tail deadlocked after superseded reloadInPlace")), 2_000)),
  ]);
  assert.equal(REALM.current, act2);
  assert.ok(act2.service, "act2 started serving cleanly");

  await main.deactivate();
  assert.equal(fs.existsSync(SERVE_LOCK_FILE), false);
});

const AB = [
  { id: "bot-alpha", name: "Alpha", agent: "claude", paused: false },
  { id: "bot-beta", name: "Beta", agent: "codex", paused: false },
];
const ALPHA_GRANT = { agent_id: AGENT_ALPHA, slug: "alpha", name: "Alpha", runtime: "claude", orca_bot_id: "bot-alpha", handback: false };
const ticketing = (srv) => async (url, init) => {
  if (String(url).endsWith("/api/fleet/events/ticket")) return jsonResp(200, { ok: true, ticket: "tk-test", agents: JSON.parse(init.body).agents, refused: [] });
  return srv.fetchImpl(url, init);
};
const hostKeyX = () => {
  const kf = path.join(home, ".config/orca-seatlink/host-key.jwk");
  if (!fs.existsSync(kf)) createHostKey(kf);
  return publicKeyX(kf);
};

test("main.mjs connect: an approved computer saves what it may wake and names the rest with the link", async () => {
  if (fs.existsSync(configFile)) fs.unlinkSync(configFile);
  const srv = approvalServer({ tenant: TENANT, publicOrigin: API, registered: { [hostKeyX()]: HOST_ID }, allowAddBots: true });
  srv.whoami.grant(HOST_ID, ALPHA_GRANT);
  const opened = [];
  const { commands, notes } = await activateWith({ run: fakeBotRun(AB), fetchImpl: ticketing(srv), openBrowser: async (u) => { opened.push(u); return { ok: true }; } });
  const res = await commands.connect({ url: API, tenant: TENANT });
  assert.equal(res.saved, true, notes.at(-1).body);
  assert.equal(res.serving, true);
  assert.deepEqual(res.seats, ["Alpha"]);
  assert.deepEqual(res.notApproved, ["Beta"]);
  assert.deepEqual(opened, [res.url]);
  assert.ok(notes.at(-1).body.includes(`Not approved yet: Beta. Approve at ${res.url} (Code: ${res.code}), then run "Mupot Seatlink: Connect this computer" again.`), notes.at(-1).body);
  assert.deepEqual(JSON.parse(fs.readFileSync(configFile, "utf8")).fleets[0].seats.map((s) => s.bot_id), ["bot-alpha"]);
  await main.deactivate();
});

test("main.mjs connect: a new computer shows the link; the next press saves what was approved, also with a bot left out", async () => {
  if (fs.existsSync(configFile)) fs.unlinkSync(configFile);
  fs.rmSync(path.join(home, ".config/orca-seatlink/host-key.jwk"), { force: true });
  const srv = approvalServer({ tenant: TENANT, publicOrigin: API, allowAddBots: true });
  const { commands, notes } = await activateWith({ run: fakeBotRun(AB), fetchImpl: ticketing(srv), openBrowser: async () => ({ ok: true }) });
  const first = await commands.connect({ url: API, tenant: TENANT });
  assert.equal(first.saved, false);
  assert.equal(fs.existsSync(configFile), false);
  srv.register(hostKeyX(), HOST_ID);
  srv.whoami.grant(HOST_ID, ALPHA_GRANT);
  const second = await commands.connect({ url: API, tenant: TENANT });
  assert.equal(second.saved, true, notes.at(-1).body);
  assert.deepEqual(second.seats, ["Alpha"]);
  assert.deepEqual(second.notApproved, ["Beta"]);
  await main.deactivate();
});

test("main.mjs connect: beside the background service, promises a pickup only when the service will do it", async () => {
  const x = hostKeyX();
  const srv = approvalServer({ tenant: TENANT, publicOrigin: API, registered: { [x]: HOST_ID }, allowAddBots: true });
  srv.whoami.grant(HOST_ID, ALPHA_GRANT);
  const managed = [{ name: "f", managed_by: "seatlink init", host: "example-host", host_key_file: path.join(home, ".config/orca-seatlink/host-key.jwk"), seats: [] }];
  for (const [fleets, expected, never] of [
    [managed, /Approve the new bots here \(each needs an agent of the same name in mupot\)\. From then on Seatlink wakes them; you do not have to run this again\./, /seatlink connect/],
    [[], /run `seatlink connect` in a terminal/, /do not have to run|handles serving/],
  ]) {
    writeConfig({ serve: "headless", fleets });
    const before = fs.readFileSync(configFile, "utf8");
    const { commands, notes } = await activateWith({ run: fakeBotRun(AB), fetchImpl: srv.fetchImpl, openBrowser: async () => ({ ok: true }), serviceStatus: async () => ({ installed: true, owned: true, running: true }) });
    const res = await commands.connect();
    assert.equal(res.saved, false);
    assert.ok(notes.at(-1).body.includes(res.url));
    assert.match(notes.at(-1).body, expected);
    assert.doesNotMatch(notes.at(-1).body, never);
    assert.equal(fs.readFileSync(configFile, "utf8"), before);
    await main.deactivate();
  }
});

test("main.mjs connect: an older mupot with no grant list saves nothing and says no more than that", async () => {
  if (fs.existsSync(configFile)) fs.unlinkSync(configFile);
  const srv = approvalServer({ tenant: TENANT, publicOrigin: API, registered: { [hostKeyX()]: HOST_ID }, allowAddBots: true });
  const fetchImpl = async (url, init) => {
    const res = await srv.fetchImpl(url, init);
    if (!String(url).endsWith("/whoami")) return res;
    const { granted, ...body } = await res.json();
    return jsonResp(res.status, body);
  };
  const { commands, notes } = await activateWith({ run: fakeBotRun(AB), fetchImpl, openBrowser: async () => ({ ok: true }) });
  const res = await commands.connect({ url: API, tenant: TENANT });
  assert.equal(res.saved, false);
  assert.match(notes.at(-1).body, /does not say which bots this computer may wake, so nothing was saved/);
  assert.doesNotMatch(notes.at(-1).body, /save your bots/);
  await main.deactivate();
});

const managedFile = (seats) => ({ serve: undefined, fleets: [{ name: "f", managed_by: "seatlink init", host: "example-host", host_agent_id: HOST_ID, host_key_file: path.join(home, ".config/orca-seatlink/host-key.jwk"), mode: "live", transport: "channel", auth_mode: "oauth-harness", seats }] });
const ALPHA_SEAT = { seat: "alpha", harness: "claude", mupot_agent_id: AGENT_ALPHA, delivery_kind: "bot", bot_id: "bot-alpha", bot_name: "Alpha", bot_mail_type: "handoff", inbox_mode: "attached", enabled: true };
const savedFleet = () => JSON.parse(fs.readFileSync(configFile, "utf8")).fleets[0];

test("main.mjs connect: names a seat it keeps without a clear match, and a stopped bot is remembered", async () => {
  const srv = approvalServer({ tenant: TENANT, publicOrigin: API, registered: { [hostKeyX()]: HOST_ID }, allowAddBots: true });
  srv.whoami.grant(HOST_ID, { ...ALPHA_GRANT, orca_bot_id: "bot-gone" });
  writeConfig(managedFile([ALPHA_SEAT, { ...ALPHA_SEAT, seat: "beta", mupot_agent_id: AGENT_BETA, bot_id: "bot-beta", bot_name: "Beta" }]));
  const fetchImpl = async (url, init) => {
    const res = await ticketing(srv)(url, init);
    if (!String(url).endsWith("/whoami")) return res;
    return jsonResp(res.status, { ...(await res.json()), stopped: [{ agent_id: AGENT_BETA, stopped_at: "2026-01-01T00:00:00Z", orca_bot_id: null }] });
  };
  const { commands, notes } = await activateWith({ run: fakeBotRun(AB), fetchImpl, openBrowser: async () => ({ ok: true }) });
  const res = await commands.connect({ url: API, tenant: TENANT });
  assert.equal(res.saved, true, notes.at(-1).body);
  assert.match(notes.at(-1).body, /Kept Alpha as it was: what mupot grants does not lead to this bot alone\./);
  assert.deepEqual(savedFleet().seats.map((s) => s.bot_id), ["bot-alpha"]);
  assert.deepEqual(savedFleet().stopped_seats?.map((s) => s.bot_id), ["bot-beta"]);
  await main.deactivate();
});

test("main.mjs connect: beside its link only the 16 bots of the request are named, the others counted", async () => {
  const many = Array.from({ length: 19 }, (_, i) => ({ id: `bot-n${i}`, name: `New${String(i).padStart(2, "0")}`, agent: "claude", paused: false }));
  const srv = approvalServer({ tenant: TENANT, publicOrigin: API, registered: { [hostKeyX()]: HOST_ID }, allowAddBots: true });
  srv.whoami.grant(HOST_ID, ALPHA_GRANT);
  writeConfig(managedFile([ALPHA_SEAT]));
  const { commands, notes } = await activateWith({ run: fakeBotRun([AB[0], ...many]), fetchImpl: ticketing(srv), openBrowser: async () => ({ ok: true }) });
  await commands.connect({ url: API, tenant: TENANT });
  const line = notes.at(-1).body.split("\n").find((l) => l.startsWith("Not approved yet:"));
  assert.equal(line.split(". Approve at")[0].split(", ").length, 16, line);
  assert.match(line, /3 more bots are not in this request; the next run asks for them\./);
  await main.deactivate();
});

test("main.mjs connect: with the service installed but not running, no pickup is promised", async () => {
  const srv = approvalServer({ tenant: TENANT, publicOrigin: API, registered: { [hostKeyX()]: HOST_ID }, allowAddBots: true });
  srv.whoami.grant(HOST_ID, ALPHA_GRANT);
  writeConfig({ ...managedFile([]), serve: "headless" });
  const { commands, notes } = await activateWith({ run: fakeBotRun(AB), fetchImpl: srv.fetchImpl, openBrowser: async () => ({ ok: true }), serviceStatus: async () => ({ installed: true, owned: true, running: false }) });
  await commands.connect();
  assert.match(notes.at(-1).body, /Run `seatlink doctor` afterwards/);
  assert.doesNotMatch(notes.at(-1).body, /do not have to run this again/);
  await main.deactivate();
});

test("main.mjs connect: an approved computer saves what it may wake when the request for new bots fails", async () => {
  if (fs.existsSync(configFile)) fs.unlinkSync(configFile);
  const srv = approvalServer({ tenant: TENANT, publicOrigin: API, registered: { [hostKeyX()]: HOST_ID }, allowAddBots: true });
  srv.whoami.grant(HOST_ID, ALPHA_GRANT);
  const fetchImpl = async (url, init) => (String(url).endsWith("/approval-request") ? jsonResp(503, { error: "x" }) : ticketing(srv)(url, init));
  const { commands, notes } = await activateWith({ run: fakeBotRun(AB), fetchImpl });
  const res = await commands.connect({ url: API, tenant: TENANT });
  assert.equal(res.saved, true, notes.at(-1).body);
  assert.deepEqual(res.seats, ["Alpha"]);
  assert.match(notes.at(-1).body, /Could not ask mupot to approve: Beta/);
  await main.deactivate();
});

test("main.mjs connect: a seat that is not woken stays in the file when the request for it fails", async () => {
  const srv = approvalServer({ tenant: TENANT, publicOrigin: API, registered: { [hostKeyX()]: HOST_ID }, allowAddBots: true });
  srv.whoami.grant(HOST_ID, ALPHA_GRANT);
  writeConfig(managedFile([ALPHA_SEAT, { ...ALPHA_SEAT, seat: "beta", mupot_agent_id: AGENT_BETA, bot_id: "bot-beta", bot_name: "Beta" }]));
  const fetchImpl = async (url, init) => {
    if (String(url).endsWith("/approval-request")) return jsonResp(503, { error: "x" });
    if (!String(url).endsWith("/api/fleet/events/ticket")) return srv.fetchImpl(url, init);
    const { agents } = JSON.parse(init.body);
    return jsonResp(200, { ok: true, ticket: "tk-test", agents: agents.filter((a) => a !== AGENT_BETA), refused: agents.filter((a) => a === AGENT_BETA).map((agent) => ({ agent, reason: "not_granted" })) });
  };
  const { commands, notes } = await activateWith({ run: fakeBotRun(AB), fetchImpl });
  const res = await commands.connect({ url: API, tenant: TENANT });
  assert.equal(res.saved, true, notes.at(-1).body);
  assert.deepEqual(savedFleet().seats.map((s) => s.bot_id).sort(), ["bot-alpha", "bot-beta"]);
  await main.deactivate();
});
