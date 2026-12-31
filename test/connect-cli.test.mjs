// One-command `seatlink connect` CLI: all flags, 6-phase pairing flow, security fail-closed checks,
// single-server serve.lock invariant, --verify non-destructive readiness, honest whoami.handback
// reporting, and zero bot OAuth/bearer token reads.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { main as cliMain } from "../lib/setup/cli.mjs";
import { makeTestIo } from "../lib/setup/io.mjs";
import { createHostKey, publicKeyX } from "../lib/setup/hostkey.mjs";
import { computerCode } from "../lib/approval-link.mjs";
import { MANAGED_BY } from "../lib/grant-seats.mjs";
import { currentBootId, inspectServeLock, processStartTime } from "../lib/serve-lock.mjs";
import { preparePairing, unapprovedLocalBots } from "../lib/setup/connect.mjs";
import { approvalServer } from "./fixtures/approval-server.mjs";

const API = "https://pot.example";
const TENANT = "example-tenant";
const HOST_ID = "11111111-2222-4333-8444-555555555555";
const AGENT_ALPHA = "aaaaaaaa-0000-4000-8000-000000000001";
const AGENT_BETA = "aaaaaaaa-0000-4000-8000-000000000002";
const AGENT_STOPPED = "aaaaaaaa-0000-4000-8000-000000000099";
const NO_SIBLING = "/nonexistent/seatlink-connect-test/fleets.json";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "seatlink-connect-"));
const cfgFile = (home) => path.join(home, ".config/orca-seatlink/fleets.json");
const keyFile = (home) => path.join(home, ".config/orca-seatlink/host-key.jwk");
const jsonResp = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const DEFAULT_BOTS = [
  { id: "bot-alpha", name: "Alpha", agent: "claude", paused: false },
];

function fakeRun({ bots = DEFAULT_BOTS, orcaOk = true, orcaCode = 0, serviceRunning = true, servicePid = "42424", extra = {} } = {}) {
  const calls = [];
  let installed = false;
  const run = async (cmd, args) => {
    const line = [cmd, ...args].join(" ");
    calls.push(line);
    if (args.at(-1) === "--help") return { ok: true, code: 0, stdout: "Usage: orca bot list [--json]", stderr: "" };
    if (args[0] === "bot" && args[1] === "list") {
      if (!orcaOk) return { ok: false, code: orcaCode, stdout: "", stderr: "orca closed" };
      return { ok: true, code: 0, stdout: JSON.stringify({ ok: true, result: { bots } }), stderr: "" };
    }
    for (const [k, v] of Object.entries(extra)) {
      if (line.startsWith(k)) return { ok: true, code: 0, stdout: "", stderr: "", ...v };
    }
    if (cmd === "pgrep") return { ok: false, code: 1, stdout: "", stderr: "" };
    if (cmd === "systemctl" && args.includes("enable")) {
      installed = true;
      return { ok: true, code: 0, stdout: "", stderr: "" };
    }
    if (cmd === "systemctl" && args.includes("restart")) {
      installed = true;
      return { ok: true, code: 0, stdout: "", stderr: "" };
    }
    if (cmd === "systemctl" && args.includes("LoadState")) {
      return { ok: true, code: 0, stdout: installed ? "loaded\n" : "not-found\n", stderr: "" };
    }
    if (cmd === "systemctl" && args.includes("FragmentPath")) {
      return { ok: true, code: 0, stdout: `${extra._unitFile ?? ""}\n`, stderr: "" };
    }
    if (cmd === "systemctl" && args.includes("is-active")) {
      return serviceRunning
        ? { ok: true, code: 0, stdout: "active\n", stderr: "" }
        : { ok: false, code: 3, stdout: "inactive\n", stderr: "" };
    }
    if (cmd === "systemctl" && args.includes("is-enabled")) {
      return serviceRunning
        ? { ok: true, code: 0, stdout: "enabled\n", stderr: "" }
        : { ok: false, code: 1, stdout: "disabled\n", stderr: "" };
    }
    if (cmd === "systemctl" && args.includes("MainPID")) {
      return { ok: true, code: 0, stdout: serviceRunning ? `${servicePid}\n` : "0\n", stderr: "" };
    }
    if (cmd === "loginctl") {
      return { ok: true, code: 0, stdout: "yes\n", stderr: "" };
    }
    return { ok: true, code: 0, stdout: "", stderr: "" };
  };
  run.calls = calls;
  return run;
}

function makeServerFetch(srv, { ticketAgents = null, ticketRefused = [], ticketError = null } = {}) {
  const ticketCalls = [];
  const allCalls = [];
  const fetchImpl = async (url, init) => {
    allCalls.push({ url: String(url), headers: init?.headers ?? {}, redirect: init?.redirect });
    if (String(url).endsWith("/api/fleet/events/ticket")) {
      const body = JSON.parse(init.body);
      ticketCalls.push(body);
      if (ticketError) return jsonResp(ticketError.status, ticketError.body);
      const agents = ticketAgents ?? body.agents;
      return jsonResp(200, { ok: true, ticket: "secret-one-time-ticket-never-printed", agents, refused: ticketRefused });
    }
    return srv.fetchImpl(url, init);
  };
  return { fetchImpl, ticketCalls, allCalls };
}

function makeDeps(home, over = {}) {
  const stateDir = path.join(home, "state");
  fs.mkdirSync(stateDir, { recursive: true });
  return {
    home,
    env: { HOME: home, DISPLAY: ":0" },
    siblingConfig: NO_SIBLING,
    platform: "linux",
    uid: process.getuid(),
    hostName: "example-host",
    orcaCli: "/usr/bin/orca",
    node: "/usr/bin/node",
    nodeVersion: "v22.14.0",
    pluginDir: path.join(import.meta.dirname, ".."),
    stateDir,
    sleep: async () => {},
    run: fakeRun(),
    ...over,
  };
}

// ── 1. Flag validation & Phase 1 detection ────────────────────────────────────────────────────

test("connect CLI: rejects --company flag, invalid --url, invalid --tenant, and Node < 22 with zero network calls", async () => {
  const home = tmp();
  let fetched = 0;
  const noNet = async () => { fetched++; throw new Error("must not call network"); };

  // --company must NEVER be accepted
  let io = makeTestIo();
  assert.equal(await cliMain(["connect", "--company", "example-co"], { io, ...makeDeps(home, { fetchImpl: noNet }) }), 2);
  assert.match(io.text(), /Unknown option '--company'/);

  // Non-HTTPS --url
  io = makeTestIo();
  assert.equal(await cliMain(["connect", "--url", "http://pot.example"], { io, ...makeDeps(home, { fetchImpl: noNet }) }), 1);
  assert.match(io.text(), /plain https/);

  // --url with query string or path
  io = makeTestIo();
  assert.equal(await cliMain(["connect", "--url", "https://pot.example/sub?x=1"], { io, ...makeDeps(home, { fetchImpl: noNet }) }), 1);
  assert.match(io.text(), /plain https/);

  // Invalid --tenant
  io = makeTestIo();
  assert.equal(await cliMain(["connect", "--tenant", "../bad"], { io, ...makeDeps(home, { fetchImpl: noNet }) }), 1);
  assert.match(io.text(), /not a valid pot tenant slug/);

  // Node < 22
  io = makeTestIo();
  assert.equal(await cliMain(["connect", "--url", API, "--tenant", TENANT], { io, ...makeDeps(home, { nodeVersion: "v20.11.0", fetchImpl: noNet }) }), 1);
  assert.match(io.text(), /Node 22/);

  assert.equal(fetched, 0, "zero network calls on validation/runtime failure");
});

test("connect Phase 1: exits 1 with one plain instruction when Orca is closed or has 0 bots (zero network calls)", async () => {
  const home = tmp();
  let fetched = 0;
  const noNet = async () => { fetched++; throw new Error("must not call network"); };

  // Orca missing / closed
  let io = makeTestIo();
  assert.equal(
    await cliMain(["connect", "--url", API, "--tenant", TENANT], {
      io,
      ...makeDeps(home, { run: fakeRun({ orcaOk: false, orcaCode: "ENOENT" }), fetchImpl: noNet }),
    }),
    1,
  );
  assert.match(io.text(), /in a terminal inside Orca, where `orca` works\./);

  // Orca open with 0 bots
  io = makeTestIo();
  assert.equal(
    await cliMain(["connect", "--url", API, "--tenant", TENANT], {
      io,
      ...makeDeps(home, { run: fakeRun({ bots: [] }), fetchImpl: noNet }),
    }),
    1,
  );
  assert.match(io.text(), /Open Orca and create a bot, then run `seatlink connect` again\./);
  assert.equal(fetched, 0, "zero network requests when Orca is closed or has 0 bots");
});

// ── 2. Full 6-phase happy path: key -> v2 approval -> browser open -> poll -> daemon -> honest handback ──

test("connect happy path: creates 0600 key, v2 approval, auto-opens browser, polls to approval, installs daemon, honest handback off, zero secrets leaked", async () => {
  const home = tmp();
  const srv = approvalServer({ tenant: TENANT, publicOrigin: API, allowAddBots: true });
  const { fetchImpl, ticketCalls, allCalls } = makeServerFetch(srv);

  const openedUrls = [];
  const io = makeTestIo();
  io.interactive = true;

  let polls = 0;
  const stateDir = path.join(home, "state");
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(
    path.join(stateDir, "service-status.json"),
    JSON.stringify({ version: "0.2.6", at: new Date().toISOString(), seats: [{ seat: "alpha", transport: "open" }] }),
  );

  const run = fakeRun({
    bots: DEFAULT_BOTS,
    extra: { _unitFile: path.join(home, ".config/systemd/user/mupot-seatlink.service") },
  });

  const code = await cliMain(["connect", "--url", API, "--tenant", TENANT], {
    io,
    ...makeDeps(home, {
      stateDir,
      run,
      fetchImpl,
      openBrowser: async (url) => {
        openedUrls.push(url);
        return { ok: true };
      },
      sleep: async () => {
        polls++;
        if (polls === 1) {
          const x = publicKeyX(keyFile(home));
          srv.register(x, HOST_ID);
          srv.whoami.grant(HOST_ID, {
            agent_id: AGENT_ALPHA,
            slug: "alpha",
            name: "Alpha",
            runtime: "claude",
            orca_bot_id: "bot-alpha",
            handback: false,
          });
        }
      },
    }),
  });

  assert.equal(code, 0, io.text());

  // Key created with mode 0600 and private key NEVER printed or transmitted
  assert.equal(fs.statSync(keyFile(home)).mode & 0o777, 0o600);
  const jwk = JSON.parse(fs.readFileSync(keyFile(home), "utf8"));
  const expectedCode = computerCode(TENANT, jwk.x);
  assert.ok(!io.text().includes(jwk.d), "private key never printed");
  assert.ok(!io.text().includes("secret-one-time-ticket-never-printed"), "ticket never printed");
  assert.ok(allCalls.every((c) => !c.headers.Authorization && !c.headers.authorization), "zero bearer/OAuth Authorization headers sent");
  assert.ok(allCalls.every((c) => c.redirect === "manual"), "every signed call uses redirect: manual");

  // v2 approval request sent with orca_bot_id and browser auto-opened with verified no-query URL
  assert.equal(srv.calls.length, 1);
  assert.equal(srv.calls[0].body.sig_version, 2);
  assert.deepEqual(srv.calls[0].body.bots, [{ name: "Alpha", agent_id: null, orca_bot_id: "bot-alpha" }]);
  assert.equal(openedUrls.length, 1);
  assert.match(openedUrls[0], /^https:\/\/pot\.example\/computers\/approve\/creq_[0-9a-f]{32}$/);
  assert.ok(!openedUrls[0].includes("?") && !openedUrls[0].includes("#"));
  assert.match(io.text(), new RegExp(`Code: ${expectedCode}`));

  // Config written with serve: "headless", serve_lock: true, managed_by, immutable bot_id + agent_id
  const cfg = JSON.parse(fs.readFileSync(cfgFile(home), "utf8"));
  assert.equal(cfg.serve, "headless");
  assert.equal(cfg.serve_lock, true);
  assert.equal(cfg.mupot_api_url, API);
  assert.equal(cfg.mupot_tenant, TENANT);
  assert.equal(cfg.fleets[0].managed_by, MANAGED_BY);
  assert.equal(cfg.fleets[0].host_agent_id, HOST_ID);
  assert.deepEqual(cfg.fleets[0].seats.map((s) => [s.bot_id, s.mupot_agent_id]), [["bot-alpha", AGENT_ALPHA]]);

  // Daemon installed & ticket checked
  assert.ok(run.calls.some((c) => c.includes("systemctl --user enable mupot-seatlink.service")));
  assert.equal(ticketCalls.length, 1);

  // Handback off says nothing to the person, and no address with a placeholder is printed.
  assert.doesNotMatch(io.text(), /handback|<company>|flight_control/i);
  assert.match(io.text(), /✓ Alpha: ready, mail wakes it from now on/);
});

// ── 3. Flags: --no-open, headless, non-TTY, --no-wait, --json ────────────────────────────────

test("connect flags: --no-open, headless SSH, non-TTY skip browser; --no-wait exits 0; --json emits structured output", async () => {
  // (a) --no-open + --no-wait
  const home1 = tmp();
  const srv1 = approvalServer({ tenant: TENANT, publicOrigin: API });
  const opened1 = [];
  const io1 = makeTestIo();
  io1.interactive = true;
  assert.equal(
    await cliMain(["connect", "--url", API, "--tenant", TENANT, "--no-open", "--no-wait"], {
      io: io1,
      ...makeDeps(home1, {
        fetchImpl: srv1.fetchImpl,
        openBrowser: async (u) => { opened1.push(u); return { ok: true }; },
      }),
    }),
    0,
    io1.text(),
  );
  assert.equal(opened1.length, 0, "--no-open never opens browser");
  assert.match(io1.text(), /Code: [0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}/);
  assert.match(io1.text(), /--no-wait/);

  // (b) Headless SSH skips browser even without --no-open
  const home2 = tmp();
  const srv2 = approvalServer({ tenant: TENANT, publicOrigin: API });
  const opened2 = [];
  const io2 = makeTestIo();
  io2.interactive = true;
  assert.equal(
    await cliMain(["connect", "--url", API, "--tenant", TENANT, "--no-wait"], {
      io: io2,
      ...makeDeps(home2, {
        env: { HOME: home2, SSH_CONNECTION: "192.0.2.1 55555 192.0.2.2 22" },
        fetchImpl: srv2.fetchImpl,
        openBrowser: async (u) => { opened2.push(u); return { ok: true }; },
      }),
    }),
    0,
  );
  assert.equal(opened2.length, 0, "headless SSH never opens browser");

  // (c) Non-TTY skips browser even with DISPLAY set
  const home3 = tmp();
  const srv3 = approvalServer({ tenant: TENANT, publicOrigin: API });
  const opened3 = [];
  const io3 = makeTestIo();
  io3.interactive = false;
  assert.equal(
    await cliMain(["connect", "--url", API, "--tenant", TENANT, "--no-wait"], {
      io: io3,
      ...makeDeps(home3, {
        fetchImpl: srv3.fetchImpl,
        openBrowser: async (u) => { opened3.push(u); return { ok: true }; },
      }),
    }),
    0,
  );
  assert.equal(opened3.length, 0, "non-TTY never opens browser");

  // (d) --json + --no-wait emits valid JSON with no private key
  const home4 = tmp();
  const srv4 = approvalServer({ tenant: TENANT, publicOrigin: API });
  const io4 = makeTestIo();
  io4.interactive = true;
  assert.equal(
    await cliMain(["connect", "--url", API, "--tenant", TENANT, "--no-wait", "--json"], {
      io: io4,
      ...makeDeps(home4, { fetchImpl: srv4.fetchImpl }),
    }),
    0,
    io4.text(),
  );
  const parsed = JSON.parse(io4.text());
  const jwk4 = JSON.parse(fs.readFileSync(keyFile(home4), "utf8"));
  assert.equal(parsed.ok, true);
  assert.equal(parsed.phase, "approval");
  assert.equal(parsed.tenant, TENANT);
  assert.equal(parsed.approval.status, "pending");
  assert.equal(parsed.approval.code, computerCode(TENANT, jwk4.x));
  assert.equal(parsed.approval.opened_browser, false);
  assert.ok(!io4.text().includes(jwk4.d), "JSON never includes private key");
});

// ── 4. --plugin mode & single-server serve.lock invariant ────────────────────────────────────

test("connect --plugin: omits headless daemon, prints plugin-path, and enforces single-server serve.lock invariant", async () => {
  // Case A: clean host -> writes plugin config, omits daemon, prints pluginDir
  const home1 = tmp();
  fs.mkdirSync(path.dirname(keyFile(home1)), { recursive: true });
  const x1 = createHostKey(keyFile(home1));
  const srv1 = approvalServer({ tenant: TENANT, publicOrigin: API, registered: { [x1]: HOST_ID } });
  srv1.whoami.grant(HOST_ID, { agent_id: AGENT_ALPHA, slug: "alpha", name: "Alpha", runtime: "claude", orca_bot_id: "bot-alpha", handback: false });
  const { fetchImpl: fetch1 } = makeServerFetch(srv1);

  const run1 = fakeRun({ bots: DEFAULT_BOTS, serviceRunning: false });
  const io1 = makeTestIo();
  const pluginDir = path.join(import.meta.dirname, "..");
  assert.equal(
    await cliMain(["connect", "--url", API, "--tenant", TENANT, "--plugin"], {
      io: io1,
      ...makeDeps(home1, { run: run1, fetchImpl: fetch1, pluginDir }),
    }),
    0,
    io1.text(),
  );
  const cfg1 = JSON.parse(fs.readFileSync(cfgFile(home1), "utf8"));
  assert.equal(cfg1.serve, undefined, "plugin mode omits serve: headless");
  assert.equal(cfg1.serve_lock, true, "plugin mode enables serve_lock");
  assert.ok(!run1.calls.some((c) => c.includes("systemctl --user enable")), "plugin mode does not install systemd service");
  assert.ok(io1.text().includes(pluginDir), "prints seatlink plugin-path");
  assert.doesNotMatch(io1.text(), /handback/i);
  assert.equal(io1.out.at(-1), "Done. Now add the plugin path above in Orca → Settings → Plugins.");

  // Case B: live headless daemon holds serve.lock -> --plugin refuses (single-server invariant)
  const home2 = tmp();
  fs.mkdirSync(path.dirname(keyFile(home2)), { recursive: true });
  const x2 = createHostKey(keyFile(home2));
  const srv2 = approvalServer({ tenant: TENANT, publicOrigin: API, registered: { [x2]: HOST_ID } });
  srv2.whoami.grant(HOST_ID, { agent_id: AGENT_ALPHA, slug: "alpha", name: "Alpha", runtime: "claude", orca_bot_id: "bot-alpha" });
  const stateDir2 = path.join(home2, "state");
  fs.mkdirSync(stateDir2, { recursive: true });
  fs.writeFileSync(
    path.join(stateDir2, "serve.lock"),
    JSON.stringify({ token: "live-headless", pid: process.ppid, role: "headless", bootId: currentBootId(), startTime: processStartTime(process.ppid) }) + "\n",
    { mode: 0o600 },
  );

  const io2 = makeTestIo();
  assert.equal(
    await cliMain(["connect", "--url", API, "--tenant", TENANT, "--plugin"], {
      io: io2,
      ...makeDeps(home2, { stateDir: stateDir2, run: fakeRun({ bots: DEFAULT_BOTS, serviceRunning: false }), fetchImpl: srv2.fetchImpl }),
    }),
    1,
  );
  assert.match(io2.text(), /serve\.lock/);
  assert.match(io2.text(), /seatlink service uninstall/);
  assert.equal(fs.existsSync(cfgFile(home2)), false, "refused --plugin writes no config");
});

// ── 5. Security fail-closed: code_mismatch, query-string URL rejection, bad key perms ────────

test("connect security: fails closed on code_mismatch, query-string/fragment approval URLs, and 0644 key file without opening browser", async () => {
  // (a) code_mismatch
  const home1 = tmp();
  const srv1 = approvalServer({ tenant: TENANT, publicOrigin: API, mismatchCode: "ZZZZ-ZZZZ" });
  const opened1 = [];
  const io1 = makeTestIo();
  io1.interactive = true;
  assert.equal(
    await cliMain(["connect", "--url", API, "--tenant", TENANT], {
      io: io1,
      ...makeDeps(home1, {
        fetchImpl: srv1.fetchImpl,
        openBrowser: async (u) => { opened1.push(u); return { ok: true }; },
      }),
    }),
    1,
  );
  assert.equal(opened1.length, 0, "code_mismatch must never open browser");
  assert.ok(!io1.text().includes("https://pot.example/computers/approve/"), "code_mismatch must never print link");
  assert.match(io1.text(), /not the one seatlink worked out/);

  // (b) Server returns approval URL with query string (?company_slug=example) -> rejected as malformed
  const home2 = tmp();
  fs.mkdirSync(path.dirname(keyFile(home2)), { recursive: true });
  const x2 = createHostKey(keyFile(home2));
  const opened2 = [];
  const io2 = makeTestIo();
  io2.interactive = true;
  const queryFetch = async (url) => {
    if (String(url).endsWith("/whoami")) return jsonResp(404, { error: "not_enrolled" });
    return jsonResp(200, {
      ok: true,
      request_id: "creq_0123456789abcdef0123456789abcdef",
      path: "/computers/approve/creq_0123456789abcdef0123456789abcdef",
      url: `${API}/computers/approve/creq_0123456789abcdef0123456789abcdef?company_slug=example`,
      code: computerCode(TENANT, x2),
      expires_at: new Date(Date.now() + 3600_000).toISOString(),
      created: true,
    });
  };
  assert.equal(
    await cliMain(["connect", "--url", API, "--tenant", TENANT], {
      io: io2,
      ...makeDeps(home2, {
        fetchImpl: queryFetch,
        openBrowser: async (u) => { opened2.push(u); return { ok: true }; },
      }),
    }),
    1,
  );
  assert.equal(opened2.length, 0, "query-string approval URL must never open browser");
  assert.ok(!io2.text().includes("company_slug"), "query-string URL never printed");

  // (c) Key file readable by others (0644) -> exits 1 with chmod 600 guidance
  const home3 = tmp();
  fs.mkdirSync(path.dirname(keyFile(home3)), { recursive: true });
  createHostKey(keyFile(home3));
  fs.chmodSync(keyFile(home3), 0o644);
  const io3 = makeTestIo();
  assert.equal(
    await cliMain(["connect", "--url", API, "--tenant", TENANT], {
      io: io3,
      ...makeDeps(home3, { fetchImpl: async () => { throw new Error("must not call network"); } }),
    }),
    1,
  );
  assert.match(io3.text(), /chmod 600/);
});

// ── 6. Phase 6: --verify honesty & handback on vs off + add_bots v1 fallback ──────────────────

test("connect Phase 6: --verify never claims Wake verified without proof; handback reports on only when true", async () => {
  const home = tmp();
  fs.mkdirSync(path.dirname(keyFile(home)), { recursive: true });
  const x = createHostKey(keyFile(home));
  const srv = approvalServer({ tenant: TENANT, publicOrigin: API, registered: { [x]: HOST_ID } });
  srv.whoami.grant(HOST_ID, {
    agent_id: AGENT_ALPHA,
    slug: "alpha",
    name: "Alpha",
    runtime: "claude",
    orca_bot_id: "bot-alpha",
    handback: true,
  });
  const { fetchImpl } = makeServerFetch(srv);
  const stateDir = path.join(home, "state");
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(
    path.join(stateDir, "service-status.json"),
    JSON.stringify({ version: "0.2.6", at: new Date().toISOString(), seats: [{ seat: "alpha", transport: "open" }] }),
  );
  const run = fakeRun({
    bots: DEFAULT_BOTS,
    extra: { _unitFile: path.join(home, ".config/systemd/user/mupot-seatlink.service") },
  });

  // --verify without actual idle wake proof: ready/untested, NEVER claims "Wake verified"
  const io1 = makeTestIo();
  assert.equal(
    await cliMain(["connect", "--url", API, "--tenant", TENANT, "--verify"], {
      io: io1,
      ...makeDeps(home, { stateDir, run, fetchImpl }),
    }),
    0,
    io1.text(),
  );
  assert.equal(io1.out.filter((l) => /handback/i.test(l)).length, 1);
  assert.match(io1.text(), /Task handback is on for Alpha\./);
  assert.doesNotMatch(io1.text(), /Wake verified/i, "must NEVER claim Wake verified without actual proof");
  assert.match(io1.text(), /untested/);

  // --verify with JSON output when transport is NOT open -> fails honestly (exit 1)
  fs.writeFileSync(
    path.join(stateDir, "service-status.json"),
    JSON.stringify({ version: "0.2.6", at: new Date().toISOString(), seats: [{ seat: "alpha", transport: "closed" }] }),
  );
  const io2 = makeTestIo();
  assert.equal(
    await cliMain(["connect", "--url", API, "--tenant", TENANT, "--verify", "--json"], {
      io: io2,
      ...makeDeps(home, { stateDir, run, fetchImpl }),
    }),
    1,
  );
  const j2 = JSON.parse(io2.text());
  assert.equal(j2.ok, false);
  assert.equal(j2.verify.wake_verified, false);
  assert.equal(j2.verify.status, "failed");
  assert.equal(j2.bots[0].handback, "on");

  // --verify with explicit proof hook returning verified: true -> reports Wake verified
  const io3 = makeTestIo();
  assert.equal(
    await cliMain(["connect", "--url", API, "--tenant", TENANT, "--verify"], {
      io: io3,
      ...makeDeps(home, {
        stateDir,
        run,
        fetchImpl,
        verifyWake: async () => ({ verified: true, detail: "4-step idle wake proof confirmed." }),
      }),
    }),
    0,
    io3.text(),
  );
  assert.match(io3.text(), /Wake verified: 4-step idle wake proof confirmed\./);
});

test("connect add_bots: requests only non-paused bots absent from whoami.granted and whoami.stopped (even after rename) with v1 fallback", async () => {
  const home = tmp();
  fs.mkdirSync(path.dirname(keyFile(home)), { recursive: true });
  const x = createHostKey(keyFile(home));
  const srv = approvalServer({ tenant: TENANT, publicOrigin: API, registered: { [x]: HOST_ID }, allowAddBots: true, v1Only: true });
  srv.whoami.grant(HOST_ID, { agent_id: AGENT_ALPHA, slug: "alpha", name: "Alpha", runtime: "claude", orca_bot_id: "bot-alpha", handback: false });
  srv.whoami.stop(HOST_ID, { agent_id: AGENT_STOPPED, stopped_at: "2026-12-20T00:00:00Z", orca_bot_id: "bot-stopped" });

  const localBots = [
    { id: "bot-alpha", name: "AlphaRenamed", agent: "claude", paused: false },
    { id: "bot-stopped", name: "StoppedRenamed", agent: "codex", paused: false },
    { id: "bot-paused", name: "PausedBot", agent: "claude", paused: true },
    { id: "bot-beta", name: "BetaNew", agent: "codex", paused: false },
  ];

  const io = makeTestIo();
  assert.equal(
    await cliMain(["connect", "--url", API, "--tenant", TENANT, "--no-open", "--no-wait", "--json"], {
      io,
      ...makeDeps(home, { run: fakeRun({ bots: localBots }), fetchImpl: srv.fetchImpl }),
    }),
    0,
    io.text(),
  );
  // v2 attempted first, then automatic v1 fallback; ONLY bot-beta requested!
  assert.equal(srv.calls.length, 2);
  assert.equal(srv.calls[0].body.sig_version, 2);
  assert.deepEqual(srv.calls[0].body.bots, [{ name: "BetaNew", agent_id: null, orca_bot_id: "bot-beta" }]);
  assert.equal("sig_version" in srv.calls[1].body, false);
  assert.deepEqual(srv.calls[1].body.bots, [{ name: "BetaNew", agent_id: null }]);
  const out = JSON.parse(io.text());
  assert.equal(out.approval.sig_version, 1);
  assert.equal(out.approval.status, "pending");
});

// ── 7. Round-2 regressions: disabled seats, --plugin fail-closed blockers, >16 batch wait, guards ──

test("connect preserves locally disabled seats (enabled: false) and excludes them from activation and ticket claims", async () => {
  const home = tmp();
  fs.mkdirSync(path.dirname(keyFile(home)), { recursive: true });
  const x = createHostKey(keyFile(home));
  const srv = approvalServer({ tenant: TENANT, publicOrigin: API, registered: { [x]: HOST_ID } });
  srv.whoami.grant(HOST_ID, { agent_id: AGENT_ALPHA, slug: "alpha", name: "Alpha", runtime: "claude", orca_bot_id: "bot-alpha", handback: false });
  srv.whoami.grant(HOST_ID, { agent_id: AGENT_BETA, slug: "beta", name: "Beta", runtime: "codex", orca_bot_id: "bot-beta", handback: false });
  const { fetchImpl, ticketCalls } = makeServerFetch(srv);

  const existing = {
    config_version: 1,
    serve: "headless",
    serve_lock: true,
    mupot_api_url: API,
    mupot_tenant: TENANT,
    fleets: [{
      name: "seatlink-example-host",
      managed_by: MANAGED_BY,
      host: "example-host",
      mode: "live",
      transport: "channel",
      auth_mode: "oauth-harness",
      host_agent_id: HOST_ID,
      host_key_file: keyFile(home),
      seats: [
        { seat: "alpha", harness: "claude", mupot_agent_id: AGENT_ALPHA, delivery_kind: "bot", bot_id: "bot-alpha", bot_name: "Alpha", enabled: true },
        { seat: "beta", harness: "codex", mupot_agent_id: AGENT_BETA, delivery_kind: "bot", bot_id: "bot-beta", bot_name: "Beta", enabled: false },
      ],
    }],
  };
  fs.writeFileSync(cfgFile(home), JSON.stringify(existing, null, 2), { mode: 0o600 });

  const localBots = [
    { id: "bot-alpha", name: "Alpha", agent: "claude", paused: false },
    { id: "bot-beta", name: "Beta", agent: "codex", paused: false },
  ];
  const run = fakeRun({
    bots: localBots,
    extra: { _unitFile: path.join(home, ".config/systemd/user/mupot-seatlink.service") },
  });
  const io = makeTestIo();
  const code = await cliMain(["connect", "--url", API, "--tenant", TENANT], {
    io,
    ...makeDeps(home, { run, fetchImpl }),
  });
  assert.equal(code, 0, io.text());

  const saved = JSON.parse(fs.readFileSync(cfgFile(home), "utf8"));
  const seats = saved.fleets[0].seats;
  const alphaSeat = seats.find((s) => s.bot_id === "bot-alpha");
  const betaSeat = seats.find((s) => s.bot_id === "bot-beta");
  assert.equal(alphaSeat?.enabled, true);
  assert.equal(betaSeat?.enabled, false, "disabled seat must stay enabled: false after connect");
  assert.equal(ticketCalls.length, 1);
  assert.deepEqual(ticketCalls[0].agents, [AGENT_ALPHA], "disabled seat excluded from ticket/wake claims");
  assert.match(io.text(), /locally disabled seat/);
});

test("connect --plugin fails closed on foreign service (installed && !owned), unknown state, and findOtherServers non-empty", async () => {
  const setupApprovedHost = () => {
    const home = tmp();
    fs.mkdirSync(path.dirname(keyFile(home)), { recursive: true });
    const x = createHostKey(keyFile(home));
    const srv = approvalServer({ tenant: TENANT, publicOrigin: API, registered: { [x]: HOST_ID } });
    srv.whoami.grant(HOST_ID, { agent_id: AGENT_ALPHA, slug: "alpha", name: "Alpha", runtime: "claude", orca_bot_id: "bot-alpha" });
    const initialCfg = {
      config_version: 1,
      serve: "headless",
      serve_lock: true,
      mupot_api_url: API,
      mupot_tenant: TENANT,
      fleets: [{ name: "seatlink-example-host", managed_by: MANAGED_BY, host: "example-host", host_agent_id: HOST_ID, host_key_file: keyFile(home), seats: [] }],
    };
    fs.writeFileSync(cfgFile(home), JSON.stringify(initialCfg), { mode: 0o600 });
    return { home, srv, before: fs.readFileSync(cfgFile(home), "utf8") };
  };

  // Case 1: installed: true + owned: false (unmarked foreign unit at canonical path)
  {
    const { home, srv, before } = setupApprovedHost();
    const unitDir = path.join(home, ".config/systemd/user");
    fs.mkdirSync(unitDir, { recursive: true });
    fs.writeFileSync(path.join(unitDir, "mupot-seatlink.service"), "[Service]\nExecStart=/usr/bin/node run-headless.mjs\n");
    const io = makeTestIo();
    assert.equal(
      await cliMain(["connect", "--url", API, "--tenant", TENANT, "--plugin"], {
        io,
        ...makeDeps(home, { run: fakeRun({ bots: DEFAULT_BOTS, serviceRunning: false }), fetchImpl: srv.fetchImpl }),
      }),
      1,
    );
    assert.match(io.text(), /did not write it/);
    assert.equal(fs.readFileSync(cfgFile(home), "utf8"), before, "config.serve untouched on foreign service");
  }

  // Case 2: serviceStatus state === "unknown"
  {
    const { home, srv, before } = setupApprovedHost();
    const unitDir = path.join(home, ".config/systemd/user");
    fs.mkdirSync(unitDir, { recursive: true });
    fs.writeFileSync(path.join(unitDir, "mupot-seatlink.service"), "# seatlink-managed-by: seatlink service install\n[Service]\n");
    const runUnknown = fakeRun({
      bots: DEFAULT_BOTS,
      extra: {
        "systemctl --user is-active": { ok: false, code: "ETIMEDOUT", stdout: "", stderr: "timeout" },
        "systemctl --user is-enabled": { ok: false, code: 1, stdout: "disabled\n", stderr: "" },
      },
    });
    const io = makeTestIo();
    assert.equal(
      await cliMain(["connect", "--url", API, "--tenant", TENANT, "--plugin"], {
        io,
        ...makeDeps(home, { run: runUnknown, fetchImpl: srv.fetchImpl }),
      }),
      1,
    );
    assert.match(io.text(), /state is unknown/);
    assert.equal(fs.readFileSync(cfgFile(home), "utf8"), before, "config.serve untouched when service state unknown");
  }

  // Case 3: findOtherServers non-empty (foreign hand-made unit running without serve_lock)
  {
    const { home, srv, before } = setupApprovedHost();
    const unitDir = path.join(home, ".config/systemd/user");
    fs.mkdirSync(unitDir, { recursive: true });
    fs.writeFileSync(path.join(unitDir, "custom-seatlink.service"), "[Service]\nExecStart=/usr/bin/node /opt/seatlink/run-headless.mjs\n");
    const runForeignOther = fakeRun({
      bots: DEFAULT_BOTS,
      serviceRunning: false,
      extra: {
        "systemctl --user is-active custom-seatlink.service": { ok: true, code: 0, stdout: "active\n", stderr: "" },
        "systemctl --user is-enabled custom-seatlink.service": { ok: true, code: 0, stdout: "enabled\n", stderr: "" },
      },
    });
    const io = makeTestIo();
    assert.equal(
      await cliMain(["connect", "--url", API, "--tenant", TENANT, "--plugin"], {
        io,
        ...makeDeps(home, { run: runForeignOther, fetchImpl: srv.fetchImpl }),
      }),
      1,
    );
    assert.match(io.text(), /Another background seatlink server is present/);
    assert.equal(fs.readFileSync(cfgFile(home), "utf8"), before, "config.serve untouched when another server exists");
  }
});

test("connect with > 16 unapproved bots (17 bots): waits only for the sent 16-bot batch and completes setup cleanly", async () => {
  const home = tmp();
  const srv = approvalServer({ tenant: TENANT, publicOrigin: API, allowAddBots: true });
  const { fetchImpl } = makeServerFetch(srv);

  const seventeenBots = Array.from({ length: 17 }, (_, i) => {
    const n = String(i + 1).padStart(2, "0");
    return { id: `bot-id-${n}`, name: `Bot${n}`, agent: "claude", paused: false };
  });
  const run = fakeRun({
    bots: seventeenBots,
    extra: { _unitFile: path.join(home, ".config/systemd/user/mupot-seatlink.service") },
  });

  let polls = 0;
  const io = makeTestIo();
  const code = await cliMain(["connect", "--url", API, "--tenant", TENANT, "--no-open"], {
    io,
    ...makeDeps(home, {
      run,
      fetchImpl,
      sleep: async () => {
        polls++;
        if (polls === 1) {
          const x = publicKeyX(keyFile(home));
          srv.register(x, HOST_ID);
          // Approve ONLY the 16 bots included in the sent approval page; bot-id-17 stays unapproved.
          for (let i = 0; i < 16; i++) {
            const n = String(i + 1).padStart(2, "0");
            srv.whoami.grant(HOST_ID, {
              agent_id: `aaaaaaaa-0000-4000-8000-0000000000${n}`,
              slug: `bot${n}`,
              name: `Bot${n}`,
              runtime: "claude",
              orca_bot_id: `bot-id-${n}`,
              handback: false,
            });
          }
          // What the service writes once it has started.
          fs.writeFileSync(path.join(home, "state", "service-status.json"), JSON.stringify({ version: "x", at: new Date().toISOString(), seats: seventeenBots.slice(0, 16).map((b) => ({ seat: b.name.toLowerCase(), transport: "open" })) }));
        }
      },
    }),
  });

  assert.equal(code, 0, io.text());
  assert.equal(polls, 1, "completed immediately once the sent 16-bot batch was approved");
  assert.equal(srv.calls.length, 1);
  assert.equal(srv.calls[0].body.bots.length, 16);
  const saved = JSON.parse(fs.readFileSync(cfgFile(home), "utf8"));
  assert.equal(saved.fleets[0].seats.length, 16);
  assert.match(io.text(), /1 additional local bot beyond the 16-bot batch will be discovered automatically/);
});

test("preparePairing guards non-string url/tenant and inspectServeLock guards corrupt non-object JSON under UNREADABLE_GRACE_MS", async () => {
  const home = tmp();
  const d = makeDeps(home, { fetchImpl: async () => { throw new Error("no network"); } });
  const badUrl = await preparePairing({ url: 12345, tenant: TENANT }, d);
  assert.equal(badUrl.ok, false);
  assert.equal(badUrl.code, "bad_address");

  const badTenant = await preparePairing({ url: API, tenant: { bad: true } }, d);
  assert.equal(badTenant.ok, false);
  assert.equal(badTenant.code, "bad_tenant");

  const lockFile = path.join(home, "state", "serve.lock");
  for (const raw of ['"just-a-string"', "42", "[]", "true"]) {
    fs.writeFileSync(lockFile, raw, { mode: 0o600 });
    const mtime = fs.statSync(lockFile).mtimeMs;
    const fresh = inspectServeLock({ file: lockFile, now: () => mtime + 1000 });
    assert.equal(fresh.held, true, `fresh corrupt ${raw} fails closed within grace window`);
    assert.equal(fresh.holder, null);
    const expired = inspectServeLock({ file: lockFile, now: () => mtime + 120_000 });
    assert.equal(expired.held, false, `stale corrupt ${raw} expires as unreadable lock`);
    assert.equal(expired.deadReason, "unreadable lock");
  }
});

// ── 8. Concurrent opt-out during approval wait, disabledAgentIds filter, --plugin >16 guidance ──

test("connect re-reads config from disk after approval wait: preserves concurrent enabled:false opt-out and fails closed on corrupt or repointed config", async () => {
  // Case A: seat explicitly saved as enabled:false + non-managed fleet added on disk DURING approval wait
  {
    const home = tmp();
    const srv = approvalServer({ tenant: TENANT, publicOrigin: API, allowAddBots: true });
    const { fetchImpl, ticketCalls } = makeServerFetch(srv);
    const twoBots = [
      { id: "bot-alpha", name: "Alpha", agent: "claude", paused: false },
      { id: "bot-beta", name: "Beta", agent: "codex", paused: false },
    ];
    const run = fakeRun({
      bots: twoBots,
      extra: { _unitFile: path.join(home, ".config/systemd/user/mupot-seatlink.service") },
    });

    let polls = 0;
    const io = makeTestIo();
    const code = await cliMain(["connect", "--url", API, "--tenant", TENANT, "--no-open"], {
      io,
      ...makeDeps(home, {
        run,
        fetchImpl,
        sleep: async () => {
          polls++;
          if (polls === 1) {
            const x = publicKeyX(keyFile(home));
            srv.register(x, HOST_ID);
            srv.whoami.grant(HOST_ID, { agent_id: AGENT_ALPHA, slug: "alpha", name: "Alpha", runtime: "claude", orca_bot_id: "bot-alpha", handback: false });
            srv.whoami.grant(HOST_ID, { agent_id: AGENT_BETA, slug: "beta", name: "Beta", runtime: "codex", orca_bot_id: "bot-beta", handback: false });
            // Simulate concurrent user edit on disk during the approval wait:
            // opt out of Beta (`enabled: false`) and add a separate manual fleet.
            fs.mkdirSync(path.dirname(cfgFile(home)), { recursive: true });
            fs.writeFileSync(
              cfgFile(home),
              JSON.stringify({
                config_version: 1,
                serve: "headless",
                serve_lock: true,
                mupot_api_url: API,
                mupot_tenant: TENANT,
                fleets: [
                  {
                    name: "manual-fleet",
                    host: "other-host",
                    mode: "observe",
                    transport: "channel",
                    seats: [],
                  },
                  {
                    name: "seatlink-example-host",
                    managed_by: MANAGED_BY,
                    host: "example-host",
                    mode: "live",
                    transport: "channel",
                    auth_mode: "oauth-harness",
                    host_key_file: keyFile(home),
                    seats: [
                      { seat: "beta", harness: "codex", mupot_agent_id: AGENT_BETA, delivery_kind: "bot", bot_id: "bot-beta", bot_name: "Beta", enabled: false },
                    ],
                  },
                ],
              }),
              { mode: 0o600 },
            );
          }
        },
      }),
    });

    assert.equal(code, 0, io.text());
    const saved = JSON.parse(fs.readFileSync(cfgFile(home), "utf8"));
    assert.equal(saved.fleets.some((f) => f.name === "manual-fleet"), true, "concurrent non-managed fleet preserved");
    const managed = saved.fleets.find((f) => f.managed_by === MANAGED_BY);
    const alphaSeat = managed.seats.find((s) => s.bot_id === "bot-alpha");
    const betaSeat = managed.seats.find((s) => s.bot_id === "bot-beta");
    assert.equal(alphaSeat?.enabled, true);
    assert.equal(betaSeat?.enabled, false, "concurrently disabled seat must remain enabled: false");
    assert.deepEqual(ticketCalls[0].agents, [AGENT_ALPHA], "concurrently disabled seat excluded from ticket/activation");
  }

  // Case B: config file becomes corrupt/unparseable during approval wait -> fails closed without overwriting
  {
    const home = tmp();
    const srv = approvalServer({ tenant: TENANT, publicOrigin: API, allowAddBots: true });
    const { fetchImpl } = makeServerFetch(srv);
    const corruptText = "{ broken json written during approval wait";
    const io = makeTestIo();
    let polls = 0;
    const code = await cliMain(["connect", "--url", API, "--tenant", TENANT, "--no-open"], {
      io,
      ...makeDeps(home, {
        fetchImpl,
        sleep: async () => {
          polls++;
          if (polls === 1) {
            const x = publicKeyX(keyFile(home));
            srv.register(x, HOST_ID);
            srv.whoami.grant(HOST_ID, { agent_id: AGENT_ALPHA, slug: "alpha", name: "Alpha", runtime: "claude", orca_bot_id: "bot-alpha" });
            fs.mkdirSync(path.dirname(cfgFile(home)), { recursive: true });
            fs.writeFileSync(cfgFile(home), corruptText, { mode: 0o600 });
          }
        },
      }),
    });
    assert.equal(code, 1);
    assert.match(io.text(), /cannot be read/);
    assert.equal(fs.readFileSync(cfgFile(home), "utf8"), corruptText, "corrupt on-disk config must never be overwritten");
  }

  // Case C: config file switched to a different pot during approval wait -> fails closed without overwriting
  {
    const home = tmp();
    const srv = approvalServer({ tenant: TENANT, publicOrigin: API, allowAddBots: true });
    const { fetchImpl } = makeServerFetch(srv);
    const repointed = JSON.stringify({
      config_version: 1,
      serve: "headless",
      serve_lock: true,
      mupot_api_url: "https://other.example",
      mupot_tenant: "other-tenant",
      fleets: [],
    });
    const io = makeTestIo();
    let polls = 0;
    const code = await cliMain(["connect", "--url", API, "--tenant", TENANT, "--no-open"], {
      io,
      ...makeDeps(home, {
        fetchImpl,
        sleep: async () => {
          polls++;
          if (polls === 1) {
            const x = publicKeyX(keyFile(home));
            srv.register(x, HOST_ID);
            srv.whoami.grant(HOST_ID, { agent_id: AGENT_ALPHA, slug: "alpha", name: "Alpha", runtime: "claude", orca_bot_id: "bot-alpha" });
            fs.mkdirSync(path.dirname(cfgFile(home)), { recursive: true });
            fs.writeFileSync(cfgFile(home), repointed, { mode: 0o600 });
          }
        },
      }),
    });
    assert.equal(code, 1);
    assert.match(io.text(), /changed to https:\/\/other\.example/);
    assert.equal(fs.readFileSync(cfgFile(home), "utf8"), repointed, "repointed on-disk config must never be overwritten");
  }
});

test("unapprovedLocalBots excludes locally disabled seats matched by disabledAgentIds (bound and legacy)", () => {
  const AGENT_GAMMA = "aaaaaaaa-0000-4000-8000-000000000003";
  const oldConfig = {
    fleets: [{
      name: "seatlink-example-host",
      managed_by: MANAGED_BY,
      host: "example-host",
      seats: [
        // Disabled by mupot_agent_id without bot_id (bound grant carries orca_bot_id: "bot-beta")
        { seat: "beta", mupot_agent_id: AGENT_BETA, enabled: false },
        // Disabled by mupot_agent_id without bot_id (legacy unbound grant matches by name "Gamma")
        { seat: "gamma", mupot_agent_id: AGENT_GAMMA, enabled: false },
      ],
    }],
  };
  const listedBots = [
    { id: "bot-alpha", name: "Alpha", agent: "claude", paused: false },
    { id: "bot-beta", name: "Beta", agent: "codex", paused: false },
    { id: "bot-gamma", name: "Gamma", agent: "claude", paused: false },
    { id: "bot-delta", name: "Delta", agent: "codex", paused: false },
  ];
  const lookup = {
    ok: true,
    hostAgentId: HOST_ID,
    granted: [
      { agent_id: AGENT_ALPHA, slug: "alpha", name: "Alpha", runtime: "claude", orca_bot_id: "bot-alpha" },
      { agent_id: AGENT_BETA, slug: "beta", name: "Beta", runtime: "codex", orca_bot_id: "bot-beta" },
      { agent_id: AGENT_GAMMA, slug: "gamma", name: "Gamma", runtime: "" },
    ],
    stopped: [],
  };
  const pending = unapprovedLocalBots({ lookup, listedBots, oldConfig, host: "example-host" });
  assert.deepEqual(pending.map((b) => b.id), ["bot-delta"], "disabled seats by agent_id are not re-requested as unapproved");
});

test("connect --plugin with > 16 unapproved bots tells the user to rerun Connect instead of promising automatic discovery", async () => {
  const home = tmp();
  const srv = approvalServer({ tenant: TENANT, publicOrigin: API, allowAddBots: true });
  const { fetchImpl } = makeServerFetch(srv);

  const seventeenBots = Array.from({ length: 17 }, (_, i) => {
    const n = String(i + 1).padStart(2, "0");
    return { id: `bot-id-${n}`, name: `Bot${n}`, agent: "claude", paused: false };
  });
  const run = fakeRun({ bots: seventeenBots, serviceRunning: false });

  let polls = 0;
  const io = makeTestIo();
  const code = await cliMain(["connect", "--url", API, "--tenant", TENANT, "--plugin", "--no-open"], {
    io,
    ...makeDeps(home, {
      run,
      fetchImpl,
      sleep: async () => {
        polls++;
        if (polls === 1) {
          const x = publicKeyX(keyFile(home));
          srv.register(x, HOST_ID);
          for (let i = 0; i < 16; i++) {
            const n = String(i + 1).padStart(2, "0");
            srv.whoami.grant(HOST_ID, {
              agent_id: `aaaaaaaa-0000-4000-8000-0000000000${n}`,
              slug: `bot${n}`,
              name: `Bot${n}`,
              runtime: "claude",
              orca_bot_id: `bot-id-${n}`,
              handback: false,
            });
          }
        }
      },
    }),
  });

  assert.equal(code, 0, io.text());
  assert.match(io.text(), /Run `seatlink connect --plugin` again to approve the rest/);
  assert.doesNotMatch(io.text(), /will be discovered automatically/, "plugin mode must not promise automatic headless discovery");
});

// ── 9. Pre-release polish regressions: side-effect-free MIN_NODE_MAJOR, snapshot switch, non-string pot ──

test("importing lib/setup/connect.mjs never executes node-guard process.exit on unsupported runtimes", async () => {
  const connectUrl = new URL("../lib/setup/connect.mjs", import.meta.url).href;
  const nodeVersionUrl = new URL("../lib/node-version.mjs", import.meta.url).href;
  const script = `
    const { MIN_NODE_MAJOR } = await import(${JSON.stringify(nodeVersionUrl)});
    const { preparePairing } = await import(${JSON.stringify(connectUrl)});
    const res = await preparePairing(
      { url: "https://pot.example", tenant: "example-tenant" },
      { nodeVersion: "v20.11.0", hostName: "example-host", env: {}, home: "/tmp", siblingConfig: "/nonexistent/fleets.json" },
    );
    console.log(JSON.stringify({ imported: true, minNodeMajor: MIN_NODE_MAJOR, ok: res.ok, code: res.code }));
  `;
  const result = await new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      ["--import", "data:text/javascript,delete globalThis.WebSocket", "--input-type=module", "-e", script],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    const timer = setTimeout(() => child.kill("SIGKILL"), 8_000);
    child.on("exit", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr });
    });
  });

  assert.equal(result.signal, null);
  assert.equal(result.code, 0, `unexpected exit ${result.code}: stderr=${result.stderr}`);
  assert.doesNotMatch(result.stderr, /launchd does not restart it/, "node-guard side effect must not fire");
  const parsed = JSON.parse(result.stdout.trim());
  assert.deepEqual(parsed, { imported: true, minNodeMajor: 22, ok: false, code: "node_too_old" });
});

test("connect allows deliberate --url/--tenant switch when on-disk config stayed unchanged, while genuine concurrent repoint still fails closed", async () => {
  const OLD_API = "https://old-pot.example";
  const OLD_TENANT = "old-tenant";
  const NEW_API = "https://new-pot.example";
  const NEW_TENANT = "new-tenant";
  const THIRD_API = "https://third-pot.example";
  const THIRD_TENANT = "third-tenant";

  const seedOldManagedConfig = (home) => {
    fs.mkdirSync(path.dirname(keyFile(home)), { recursive: true });
    createHostKey(keyFile(home));
    const cfg = {
      config_version: 1,
      serve: "headless",
      serve_lock: true,
      mupot_api_url: OLD_API,
      mupot_tenant: OLD_TENANT,
      fleets: [{
        name: "seatlink-example-host",
        managed_by: MANAGED_BY,
        host: "example-host",
        mode: "live",
        transport: "channel",
        auth_mode: "oauth-harness",
        host_agent_id: HOST_ID,
        host_key_file: keyFile(home),
        seats: [],
      }],
    };
    fs.writeFileSync(cfgFile(home), JSON.stringify(cfg, null, 2), { mode: 0o600 });
  };

  // Case A: deliberate --url/--tenant switch succeeds when on-disk config did not change during approval wait
  {
    const home = tmp();
    seedOldManagedConfig(home);
    const srv = approvalServer({ tenant: NEW_TENANT, publicOrigin: NEW_API, allowAddBots: true });
    const { fetchImpl } = makeServerFetch(srv);
    const run = fakeRun({
      bots: DEFAULT_BOTS,
      extra: { _unitFile: path.join(home, ".config/systemd/user/mupot-seatlink.service") },
    });
    let polls = 0;
    const io = makeTestIo();
    const code = await cliMain(["connect", "--url", NEW_API, "--tenant", NEW_TENANT, "--no-open"], {
      io,
      ...makeDeps(home, {
        run,
        fetchImpl,
        sleep: async () => {
          polls++;
          if (polls === 1) {
            const x = publicKeyX(keyFile(home));
            srv.register(x, HOST_ID);
            srv.whoami.grant(HOST_ID, {
              agent_id: AGENT_ALPHA,
              slug: "alpha",
              name: "Alpha",
              runtime: "claude",
              orca_bot_id: "bot-alpha",
              handback: false,
            });
          }
        },
      }),
    });

    assert.equal(code, 0, io.text());
    const saved = JSON.parse(fs.readFileSync(cfgFile(home), "utf8"));
    assert.equal(saved.mupot_api_url, NEW_API);
    assert.equal(saved.mupot_tenant, NEW_TENANT);
    assert.deepEqual(saved.fleets[0].seats.map((s) => [s.bot_id, s.mupot_agent_id]), [["bot-alpha", AGENT_ALPHA]]);
  }

  // Case B: genuine concurrent repoint to a third pot during approval wait still fails closed
  {
    const home = tmp();
    seedOldManagedConfig(home);
    const srv = approvalServer({ tenant: NEW_TENANT, publicOrigin: NEW_API, allowAddBots: true });
    const { fetchImpl } = makeServerFetch(srv);
    const repointed = JSON.stringify({
      config_version: 1,
      serve: "headless",
      serve_lock: true,
      mupot_api_url: THIRD_API,
      mupot_tenant: THIRD_TENANT,
      fleets: [],
    });
    let polls = 0;
    const io = makeTestIo();
    const code = await cliMain(["connect", "--url", NEW_API, "--tenant", NEW_TENANT, "--no-open"], {
      io,
      ...makeDeps(home, {
        fetchImpl,
        sleep: async () => {
          polls++;
          if (polls === 1) {
            const x = publicKeyX(keyFile(home));
            srv.register(x, HOST_ID);
            srv.whoami.grant(HOST_ID, {
              agent_id: AGENT_ALPHA,
              slug: "alpha",
              name: "Alpha",
              runtime: "claude",
              orca_bot_id: "bot-alpha",
              handback: false,
            });
            fs.writeFileSync(cfgFile(home), repointed, { mode: 0o600 });
          }
        },
      }),
    });

    assert.equal(code, 1);
    assert.match(io.text(), /changed to https:\/\/third-pot\.example/);
    assert.equal(fs.readFileSync(cfgFile(home), "utf8"), repointed, "concurrently repointed config must not be overwritten");
  }
});

test("connect and preparePairing fail closed cleanly on non-string mupot_api_url and mupot_tenant", async () => {
  // Case A: pre-existing config has non-string mupot_api_url while --url is passed (guards preparePairing :349)
  {
    const home = tmp();
    fs.mkdirSync(path.dirname(cfgFile(home)), { recursive: true });
    fs.writeFileSync(
      cfgFile(home),
      JSON.stringify({
        config_version: 1,
        mupot_api_url: 12345,
        mupot_tenant: TENANT,
        fleets: [{ name: "manual-fleet", host: "other-host", seats: [] }],
      }),
      { mode: 0o600 },
    );
    const res = await preparePairing(
      { url: API, tenant: TENANT },
      makeDeps(home, { fetchImpl: async () => { throw new Error("must not call network"); } }),
    );
    assert.equal(res.ok, false);
    assert.equal(res.code, "config_unreadable");
    assert.match(res.what, /mupot_api_url must be a string/);
  }

  // Case B: freshOld.mupot_api_url becomes non-string during approval wait (guards connect :682)
  for (const badVal of [12345, { url: API }, ["https://pot.example"], true, null]) {
    const home = tmp();
    const srv = approvalServer({ tenant: TENANT, publicOrigin: API, allowAddBots: true });
    const { fetchImpl } = makeServerFetch(srv);
    const malformed = JSON.stringify({
      config_version: 1,
      serve: "headless",
      serve_lock: true,
      mupot_api_url: badVal,
      mupot_tenant: TENANT,
      fleets: [],
    });
    let polls = 0;
    const io = makeTestIo();
    const code = await cliMain(["connect", "--url", API, "--tenant", TENANT, "--no-open"], {
      io,
      ...makeDeps(home, {
        fetchImpl,
        sleep: async () => {
          polls++;
          if (polls === 1) {
            const x = publicKeyX(keyFile(home));
            srv.register(x, HOST_ID);
            srv.whoami.grant(HOST_ID, {
              agent_id: AGENT_ALPHA,
              slug: "alpha",
              name: "Alpha",
              runtime: "claude",
              orca_bot_id: "bot-alpha",
            });
            fs.mkdirSync(path.dirname(cfgFile(home)), { recursive: true });
            fs.writeFileSync(cfgFile(home), malformed, { mode: 0o600 });
          }
        },
      }),
    });
    assert.equal(code, 1, `expected fail-closed exit 1 for bad mupot_api_url=${JSON.stringify(badVal)}`);
    assert.match(io.text(), /mupot_api_url must be a string/);
    assert.equal(fs.readFileSync(cfgFile(home), "utf8"), malformed, "malformed config must not be overwritten");
  }
});
