// 0.2.2: a guest never types or sees a host id. Seatlink finds its host agent from the key it holds
// (mupot POST /api/fleet/events/whoami), on init, on doctor and when the service starts. Fake mupot
// only (test/fixtures/whoami-server.mjs verifies the real Ed25519 signature).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { whoamiByKey, waitForHostId, canonicalWhoamiMessage, publicXOf, mupotOrigin, WHOAMI_SIG_DOMAIN } from "../lib/host-identity.mjs";
import { createHostKey, publicKeyX } from "../lib/setup/hostkey.mjs";
import { loadHostKey } from "../lib/channel.mjs";
import { MANAGED_BY } from "../lib/setup/init.mjs";
import { createSeatlink } from "../lib/service.mjs";
import { makeRegistry } from "../lib/registry.mjs";
import { makeTestIo } from "../lib/setup/io.mjs";
import { main } from "../lib/setup/cli.mjs";
import { whoamiServer } from "./fixtures/whoami-server.mjs";
import { resolveGrantedSeats, watchGrants, servedKey, RESTART_CODE } from "../lib/grant-watch.mjs";
import { matchGrants, runtimeBotName, withGrantedSeats } from "../lib/grant-seats.mjs";
import { listBots } from "../lib/setup/init.mjs";

// A made-up guest: one host agent holds this computer's public key and is granted one bot.
// The config has no host_agent_id.
const GUEST_HOST = "11111111-2222-4333-8444-555555555555";
const BOT_AGENT = "22222222-3333-4444-8555-666666666666";
const BOT_GRANT = { agent_id: BOT_AGENT, slug: "juniper", name: "Juniper", runtime: "claude-code (Orca bot Juniper)" };
const ORCA_BOT = { id: "bot-juniper", name: "Juniper", agent: "claude", paused: false };
const OTHER_BOT = { id: "bot-scout", name: "Scout", agent: "codex", paused: false };
const NO_SIBLING = "/nonexistent/seatlink-test/fleets.json";
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "seatlink-hostid-"));
const json = (status, body, type = "application/json") => new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers: { "content-type": type } });

function freshKey() {
  const f = path.join(tmp(), "host-key.jwk");
  const x = createHostKey(f);
  return { file: f, x, key: loadHostKey(f) };
}

test("the signed bytes: domain tag, tenant, public key, ts, nonce (byte-identical to mupot)", () => {
  assert.equal(canonicalWhoamiMessage({ tenant: "mumega", x: "X", ts: 5, nonce: "n" }).toString(), `${WHOAMI_SIG_DOMAIN}\nmumega\nX\n5\nn`);
  assert.equal(WHOAMI_SIG_DOMAIN, "seat-events-whoami:v1");
  const k = freshKey();
  assert.equal(publicXOf(k.key), k.x);
});

test("whoami: the registered key gets its host; the request is signed, has no bearer, never follows a redirect, carries no private key", async () => {
  const k = freshKey();
  const srv = whoamiServer({ registered: { [k.x]: GUEST_HOST } });
  const r = await whoamiByKey({ api: "https://mupot.mumega.com/", tenant: "mumega", key: k.key, fetchImpl: srv.fetchImpl });
  assert.deepEqual(r, { ok: true, hostAgentId: GUEST_HOST, granted: [] });
  assert.equal(srv.calls[0].url, "https://mupot.mumega.com/api/fleet/events/whoami");
  assert.equal(srv.calls[0].redirect, "manual");
  assert.equal(srv.calls[0].headers.Authorization, undefined);
  assert.deepEqual(Object.keys(srv.calls[0].body).sort(), ["nonce", "sig", "ts", "x"]);
  assert.ok(!JSON.stringify(srv.calls).includes(JSON.parse(fs.readFileSync(k.file, "utf8")).d));
  // Another workspace's signature does not verify: the tenant is in the signed bytes.
  const other = whoamiServer({ tenant: "elsewhere", registered: { [k.x]: GUEST_HOST } });
  assert.equal((await whoamiByKey({ api: "https://x", tenant: "mumega", key: k.key, fetchImpl: other.fetchImpl })).reason, "clock");
});

test("whoami: every answer maps to a reason, and only some are worth waiting for", async () => {
  const k = freshKey();
  const ask = (res) => whoamiByKey({ api: "https://x", tenant: "mumega", key: k.key, fetchImpl: async () => res });
  assert.deepEqual(await ask(json(404, { error: "not_enrolled" })), { ok: false, reason: "not_enrolled", retry: true });
  // A mupot without the door (older, or seat events off): wait quietly, it may come.
  assert.deepEqual(await ask(json(404, { error: "seat_events_disabled" })), { ok: false, reason: "not_available", retry: true });
  assert.deepEqual(await ask(new Response("", { status: 302, headers: { location: "https://accounts.example" } })), { ok: false, reason: "not_available", retry: true });
  assert.deepEqual(await ask(json(200, "<html>sign in</html>", "text/html")), { ok: false, reason: "not_available", retry: true });
  assert.deepEqual(await ask(json(409, { error: "ambiguous_key" })), { ok: false, reason: "ambiguous_key", retry: false });
  assert.deepEqual(await ask(json(409, { error: "replay" })), { ok: false, reason: "replay", retry: true });
  assert.deepEqual(await ask(json(401, { error: "stale_signature" })), { ok: false, reason: "clock", retry: true });
  assert.deepEqual(await ask(json(429, { error: "rate_limited" })), { ok: false, reason: "rate_limited", retry: true });
  assert.deepEqual(await ask(json(400, { error: "bad_request" })), { ok: false, reason: "bad_request", retry: false });
  assert.deepEqual(await ask(json(503, { error: "unavailable" })), { ok: false, reason: "http_503", retry: true });
  // Never adopt a malformed id or another workspace's answer.
  assert.equal((await ask(json(200, { ok: true, agent_id: "not an id!", tenant: "mumega" }))).reason, "malformed");
  assert.equal((await ask(json(200, { ok: true, agent_id: GUEST_HOST, tenant: "other" }))).reason, "malformed");
  assert.deepEqual(await whoamiByKey({ api: "https://x", tenant: "mumega", key: k.key, fetchImpl: async () => { throw new Error("ECONNRESET"); } }), { ok: false, reason: "transport", retry: true });
});

test("waiting: asks again with a growing pause, logs once per change, and returns the host once registered", async () => {
  const k = freshKey();
  const srv = whoamiServer();
  const waits = [];
  const seen = [];
  const sleep = async (ms) => {
    waits.push(ms);
    if (waits.length === 3) srv.register(k.x, GUEST_HOST);
  };
  const id = await waitForHostId({ api: "https://x", tenant: "mumega", key: k.key, fetchImpl: srv.fetchImpl, sleep, firstMs: 1000, maxMs: 3000, onWaiting: (r) => seen.push(r) });
  assert.equal(id, GUEST_HOST);
  assert.deepEqual(waits, [1000, 2000, 3000]);
  assert.deepEqual(seen, ["not_enrolled"], "one line while it waits, not one per try");
  // Stopped: returns null without asking again.
  const ac = new AbortController();
  ac.abort();
  assert.equal(await waitForHostId({ api: "https://x", tenant: "mumega", key: k.key, fetchImpl: srv.fetchImpl, signal: ac.signal }), null);
  // Refused for good: no more tries.
  let tries = 0;
  const amb = async () => (tries++, json(409, { error: "ambiguous_key" }));
  assert.equal(await waitForHostId({ api: "https://x", tenant: "mumega", key: k.key, fetchImpl: amb, sleep: async () => {} }), null);
  assert.equal(tries, 1);
});

// ── A guest computer: already enrolled, config without a host id ─────────────────────────────

// A fresh guest has the key and the fleet, and no bot yet; `seats: true` is a 0.2.1-era config that has one.
function guestHome({ hostId, seats = false } = {}) {
  const home = tmp();
  const dir = path.join(home, ".config/orca-seatlink");
  const kf = path.join(dir, "host-key.jwk");
  const x = createHostKey(kf);
  const config = {
    config_version: 1, serve: "headless", serve_lock: true, mupot_api_url: "https://mupot.mumega.com", mupot_tenant: "mumega",
    fleets: [{ name: "seatlink-testbox", managed_by: MANAGED_BY, host: "testbox", mode: "live", transport: "channel", auth_mode: "oauth-harness", ...(hostId ? { host_agent_id: hostId } : {}), host_key_file: kf,
      seats: seats ? [{ seat: "juniper", harness: "claude", mupot_agent_id: BOT_AGENT, delivery_kind: "bot", bot_id: ORCA_BOT.id, bot_name: ORCA_BOT.name, bot_mail_type: "handoff", inbox_mode: "attached", enabled: true }] : [] }],
  };
  fs.writeFileSync(path.join(dir, "fleets.json"), JSON.stringify(config), { mode: 0o600 });
  return { home, kf, x, cfgFile: path.join(dir, "fleets.json") };
}

function fakeRun() {
  const calls = [];
  const run = async (cmd, args) => {
    calls.push([cmd, ...args].join(" "));
    if (args.at(-1) === "--help") return { ok: true, code: 0, stdout: "Usage: orca bot list [--json]", stderr: "" };
    if (args[0] === "bot" && args[1] === "list") return { ok: true, code: 0, stdout: JSON.stringify({ ok: true, result: { bots: [OTHER_BOT, ORCA_BOT] } }), stderr: "" };
    if (cmd === "pgrep") return { ok: false, code: 1, stdout: "", stderr: "" };
    if (args.join(" ").startsWith("--user show -p LoadState")) return { ok: true, code: 0, stdout: "not-found\n", stderr: "" };
    return { ok: true, code: 0, stdout: "", stderr: "" };
  };
  run.calls = calls;
  return run;
}

const cliDeps = (home, over = {}) => ({ home, env: { HOME: home }, siblingConfig: NO_SIBLING, platform: "linux", uid: process.getuid(), hostName: "testbox", orcaCli: "/usr/bin/orca", node: "/usr/bin/node", pluginDir: path.join(import.meta.dirname, ".."), stateDir: path.join(home, "state"), run: fakeRun(), ...over });

test("guest: `seatlink init` with no flags finds host the host and its granted bot Juniper by itself; no id typed, none on screen", async () => {
  const b = guestHome();
  const srv = whoamiServer({ registered: { [b.x]: GUEST_HOST }, grants: { [GUEST_HOST]: [BOT_GRANT] } });
  // Enter for the address and the workspace, then save. Nothing else is asked.
  const io = makeTestIo(["", "", "y"]);
  assert.equal(await main(["init", "--no-service"], { io, ...cliDeps(b.home, { fetchImpl: srv.fetchImpl }) }), 0, io.text());
  const cfg = JSON.parse(fs.readFileSync(b.cfgFile, "utf8"));
  assert.equal(cfg.fleets.length, 1);
  assert.equal(cfg.fleets[0].host_agent_id, GUEST_HOST);
  assert.equal(cfg.fleets[0].host_key_file, b.kf, "the same key");
  assert.equal(publicKeyX(b.kf), b.x);
  assert.deepEqual(cfg.fleets[0].seats.map((s) => [s.seat, s.bot_id, s.bot_name, s.mupot_agent_id]), [["juniper", ORCA_BOT.id, "Juniper", BOT_AGENT]], "the bot's agent maps to the Orca bot its runtime label names");
  const out = io.text();
  assert.match(out, /mupot has approved this computer/);
  assert.match(out, /Seatlink will wake: Juniper/);
  assert.doesNotMatch(out, /host id|agent id/i);
  assert.ok(!out.includes(GUEST_HOST) && !out.includes(BOT_AGENT), "no id on screen");
  assert.ok(!out.includes("?") || out.split("\n").filter((l) => l.startsWith("? ")).every((l) => /Mupot address|Mupot workspace|Save to/.test(l)), "only the address, workspace and save questions");
  assert.equal(srv.calls.length, 1);
  // --verbose shows the ids; a re-run keeps the same bot.
  const io2 = makeTestIo(["", "", "y"]);
  assert.equal(await main(["init", "--no-service", "--verbose"], { io: io2, ...cliDeps(b.home, { fetchImpl: srv.fetchImpl }) }), 0, io2.text());
  assert.ok(io2.text().includes(GUEST_HOST));
  assert.deepEqual(JSON.parse(fs.readFileSync(b.cfgFile, "utf8")).fleets[0].seats.map((s) => s.bot_id), [ORCA_BOT.id]);
});

test("approved but no bot granted yet: init says it waits for the admin to approve the bots", async () => {
  const b = guestHome();
  const srv = whoamiServer({ registered: { [b.x]: GUEST_HOST } });
  const io = makeTestIo(["", "", "y"]);
  assert.equal(await main(["init", "--no-service"], { io, ...cliDeps(b.home, { fetchImpl: srv.fetchImpl }) }), 0, io.text());
  // Served by the background service: it checks only until its first bots are approved.
  assert.match(io.text(), /Waiting for the approval of your bots, on the bot's page in mupot\.\n  The background service keeps checking and wakes each bot once it is approved, also a bot you add later: you do not have to run seatlink again for it\./);
  // Served by the Orca plugin: nothing looks bots up by itself, and init says so.
  const cfg = JSON.parse(fs.readFileSync(b.cfgFile, "utf8"));
  delete cfg.serve;
  delete cfg.serve_lock;
  fs.writeFileSync(b.cfgFile, JSON.stringify(cfg), { mode: 0o600 });
  const io2 = makeTestIo(["", "", "y"]);
  assert.equal(await main(["init", "--no-service"], { io: io2, ...cliDeps(b.home, { fetchImpl: srv.fetchImpl }) }), 0, io2.text());
  assert.match(io2.text(), /Waiting for the approval of your bots, on the bot's page in mupot\.\n  In Orca plugin mode seatlink does not look up bots by itself: once they are approved, run seatlink connect --plugin\./);
  assert.doesNotMatch(io2.text(), /keeps checking/, "plugin mode makes no promise it cannot keep");
  assert.deepEqual(JSON.parse(fs.readFileSync(b.cfgFile, "utf8")).fleets[0].seats, []);
});

test("guest: the service starts with no host id and no bot in the config, finds the host and Juniper, and signs its ticket for the bot's agent", async (t) => {
  const b = guestHome();
  const tickets = [];
  const srv = whoamiServer({
    registered: { [b.x]: GUEST_HOST },
    grants: { [GUEST_HOST]: [BOT_GRANT] },
    fallback: async (url, init) => {
      assert.equal(url, "https://mupot.mumega.com/api/fleet/events/ticket");
      const body = JSON.parse(init.body);
      const msg = Buffer.from(["seat-events-ticket:v1", "mumega", body.host_agent_id, BOT_AGENT, String(body.ts), body.nonce].join("\n"));
      assert.ok(crypto.verify(null, msg, crypto.createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: b.x }, format: "jwk" }), Buffer.from(body.sig, "base64url")));
      tickets.push(body);
      return json(200, { ticket: "fixture-ticket", agents: [BOT_AGENT], refused: [] });
    },
  });
  const sockets = [];
  class Socket {
    constructor(url) { this.url = url; sockets.push(this); }
    addEventListener() {}
    send() {}
    close() {}
  }
  const logs = [];
  const orca = { listTerminals: async () => [], sendPrompt: async () => ({ accepted: true }), isIdle: async () => true, send: async () => ({ ok: true }) };
  const fileConfig = JSON.parse(fs.readFileSync(b.cfgFile, "utf8"));
  // What run-headless does before it starts the service (in memory only).
  const res = await resolveGrantedSeats({ config: fileConfig, host: "testbox", fetchImpl: srv.fetchImpl, listBots: () => listBots({ run: fakeRun(), orcaCli: "/usr/bin/orca" }) });
  assert.equal(res.state, "approved");
  assert.deepEqual(res.added, ["Juniper"]);
  const config = res.config;
  const svc = createSeatlink({
    config: { ...config, channel_keepalive_ms: 0 }, orca, registry: makeRegistry({ orca, file: path.join(tmp(), "registry.json") }),
    state: { getCursor: () => 0, setCursor: () => {}, receipt: () => {} }, host: "testbox", log: (l) => logs.push(l), herdrRunning: () => false,
    fetchImpl: srv.fetchImpl, WebSocketImpl: Socket, hostIdOptions: { sleep: async () => {} },
  });
  t.after(() => svc.stop());
  await svc.start();
  for (let n = 0; n < 200 && !sockets.length; n++) await new Promise((r) => setImmediate(r));
  assert.equal(sockets.length, 1, logs.join("\n"));
  assert.equal(tickets.length, 1);
  assert.equal(tickets[0].host_agent_id, GUEST_HOST);
  assert.deepEqual(JSON.parse(fs.readFileSync(b.cfgFile, "utf8")), fileConfig, "the service never rewrites its config");
});

test("before approval the service waits quietly (no stream-down alert), then connects once the key is registered", async (t) => {
  const b = guestHome({ seats: true });
  let release;
  const gate = new Promise((r) => (release = r));
  const srv = whoamiServer({ fallback: async () => json(200, { ticket: "t", agents: [BOT_AGENT], refused: [] }) });
  const sockets = [];
  class Socket {
    constructor(url) { sockets.push(url); }
    addEventListener() {}
    send() {}
    close() {}
  }
  const logs = [];
  const orca = { listTerminals: async () => [], sendPrompt: async () => ({ accepted: true }), isIdle: async () => true, send: async () => ({ ok: true }) };
  const config = JSON.parse(fs.readFileSync(b.cfgFile, "utf8"));
  const svc = createSeatlink({
    config: { ...config, channel_keepalive_ms: 0, stream_watch_ms: 0 }, orca, registry: makeRegistry({ orca, file: path.join(tmp(), "registry.json") }),
    state: { getCursor: () => 0, setCursor: () => {}, receipt: () => {} }, host: "testbox", log: (l) => logs.push(l), herdrRunning: () => false,
    fetchImpl: srv.fetchImpl, WebSocketImpl: Socket, hostIdOptions: { sleep: () => gate },
  });
  t.after(() => svc.stop());
  await svc.start();
  for (let n = 0; n < 50; n++) await new Promise((r) => setImmediate(r));
  assert.equal(svc.status()[0].transport, "waiting:approval");
  assert.equal(svc.seats.get("juniper").downSince, null, "waiting is not an outage");
  assert.equal(sockets.length, 0);
  // The log says where to read the code, never the code itself (0.2.6).
  assert.equal(logs.filter((l) => l.includes("Waiting for mupot to approve this computer. Run seatlink doctor to see the code to send your admin")).length, 1);
  assert.ok(!logs.some((l) => l.includes(b.x)), "no log line holds the admin code");
  srv.register(b.x, GUEST_HOST);
  release();
  for (let n = 0; n < 200 && !sockets.length; n++) await new Promise((r) => setImmediate(r));
  assert.equal(sockets.length, 1);
});

test("doctor: no host id in the config — finds it and checks grants as that host; not yet registered — says so in plain words with the code", async () => {
  const b = guestHome({ seats: true });
  const tickets = [];
  const srv = whoamiServer({
    registered: { [b.x]: GUEST_HOST },
    fallback: async (url, init) => {
      if (url.startsWith("https://api.github.com/")) return json(200, []);
      tickets.push(JSON.parse(init.body));
      return json(200, { ticket: "SECRET-TICKET", agents: [BOT_AGENT], refused: [] });
    },
  });
  let io = makeTestIo();
  await main(["doctor"], { io, ...cliDeps(b.home, { fetchImpl: srv.fetchImpl }) });
  assert.match(io.text(), /mupot has approved this computer\./);
  assert.match(io.text(), /Granted: mupot lets this computer hear about its mail/);
  assert.equal(tickets[0].host_agent_id, GUEST_HOST);
  assert.ok(!io.text().includes(GUEST_HOST));

  const g = guestHome();
  const none = whoamiServer({ fallback: async () => json(200, []) });
  io = makeTestIo();
  assert.equal(await main(["doctor"], { io, ...cliDeps(g.home, { fetchImpl: none.fetchImpl }) }), 1);
  assert.match(io.text(), new RegExp(`Waiting for mupot to approve this computer\\.[\\s\\S]*Send this code to your admin: ${g.x}`));
  assert.match(io.text(), /The background service keeps checking and wakes each bot once it is approved, also a bot you add later/);
  assert.doesNotMatch(io.text(), /--host-id|host id/i);
});

test("--host-id still works as an override for old setups; with no answer from mupot the earlier bots are kept", async () => {
  const b = guestHome({ seats: true });
  const io = makeTestIo(["", "", "y"]);
  const fetchImpl = async () => { throw new Error("offline"); };
  assert.equal(await main(["init", "--no-service", "--host-id", GUEST_HOST.toUpperCase()], { io, ...cliDeps(b.home, { fetchImpl }) }), 0, io.text());
  const fleet = JSON.parse(fs.readFileSync(b.cfgFile, "utf8")).fleets[0];
  assert.equal(fleet.host_agent_id, GUEST_HOST);
  assert.deepEqual(fleet.seats.map((s) => s.mupot_agent_id), [BOT_AGENT]);
  const bad = makeTestIo(["", "", "y"]);
  assert.equal(await main(["init", "--no-service", "--host-id", "nope"], { io: bad, ...cliDeps(b.home, { fetchImpl }) }), 1);
  assert.match(bad.text(), /Leave out --host-id/);
});

test("doctor, before any bot: approved with no grant says it waits for the admin to approve the bots", async () => {
  const b = guestHome();
  const srv = whoamiServer({ registered: { [b.x]: GUEST_HOST }, fallback: async () => json(200, []) });
  const io = makeTestIo();
  assert.equal(await main(["doctor"], { io, ...cliDeps(b.home, { fetchImpl: srv.fetchImpl }) }), 1);
  assert.match(io.text(), /mupot has approved this computer\. Waiting for the approval of your bots, on the bot's page in mupot\./);
  srv.grant(GUEST_HOST, BOT_GRANT);
  const io2 = makeTestIo();
  await main(["doctor"], { io: io2, ...cliDeps(b.home, { fetchImpl: srv.fetchImpl }) });
  assert.match(io2.text(), /Approved, and found by name: Juniper/);
});

// ── Granted agents → local Orca bots, by name (lib/grant-seats.mjs) ───────────────────────────

test("the runtime label names the bot: 'claude-code (Orca bot Juniper)' → Juniper", () => {
  assert.equal(runtimeBotName("claude-code (Orca bot Juniper)"), "Juniper");
  assert.equal(runtimeBotName("claude-code"), null);
  assert.equal(runtimeBotName(""), null);
});

test("matching: runtime label first, then exact name or slug; two candidates ask, none says so; one bot never wakes two agents", () => {
  const bots = [ORCA_BOT, OTHER_BOT, { id: "bot-helper-1", name: "Helper", agent: "claude" }, { id: "bot-helper-2", name: "helper", agent: "codex" }];
  const byRuntime = { agent_id: "a1", slug: "juni", name: "Juni the agent", runtime: "claude-code (Orca bot Juniper)" };
  const byName = { agent_id: "a2", slug: "x", name: "scout", runtime: "" };
  const twoBots = { agent_id: "a3", slug: "helper", name: "Helper", runtime: "" };
  const nobody = { agent_id: "a4", slug: "ghost", name: "Ghost", runtime: "codex" };
  const m = matchGrants([byRuntime, byName, twoBots, nobody], bots);
  assert.deepEqual(m.matched.map((x) => [x.agent.agent_id, x.bot.name]), [["a1", "Juniper"], ["a2", "Scout"]]);
  assert.deepEqual(m.ambiguous.map((x) => [x.agent.agent_id, x.choices.map((b) => b.name)]), [["a3", ["Helper", "helper"]]]);
  assert.deepEqual(m.unmatched.map((a) => a.agent_id), ["a4"]);
  // An earlier choice is kept while its bot exists.
  assert.equal(matchGrants([twoBots], bots, { keep: new Map([["a3", "bot-helper-2"]]) }).matched[0].bot.name, "helper");
  // Two agents claiming one bot: both are asked about, neither is guessed.
  const twice = matchGrants([byRuntime, { agent_id: "a5", slug: "juniper", name: "Juniper", runtime: "" }], bots);
  assert.equal(twice.matched.length, 0);
  assert.deepEqual(twice.ambiguous.map((x) => x.agent.agent_id).sort(), ["a1", "a5"]);
});

test("the service's in-memory seats: only the init fleet changes, earlier seats are kept, an agent another fleet wakes is not added", () => {
  const b = guestHome({ seats: true });
  const cfg = JSON.parse(fs.readFileSync(b.cfgFile, "utf8"));
  const hand = { name: "hand", host: "testbox", mode: "live", seats: [{ seat: "x", mupot_agent_id: "held-elsewhere", enabled: true }] };
  const config = { ...cfg, fleets: [hand, ...cfg.fleets] };
  const granted = [BOT_GRANT, { agent_id: "scout-agent", slug: "scout", name: "Scout", runtime: "" }, { agent_id: "held-elsewhere", slug: "s", name: "Scout", runtime: "" }];
  const out = withGrantedSeats(config, { host: "testbox", hostAgentId: GUEST_HOST, granted, bots: [ORCA_BOT, OTHER_BOT] });
  assert.deepEqual(out.config.fleets[0], hand, "a hand-made fleet is served as written");
  assert.equal(out.config.fleets[1].host_agent_id, GUEST_HOST);
  assert.deepEqual(out.config.fleets[1].seats.map((s) => [s.bot_name, s.mupot_agent_id]), [["Juniper", BOT_AGENT], ["Scout", "scout-agent"]]);
  assert.deepEqual(out.added, ["Scout"]);
  assert.deepEqual(config.fleets[1].seats.length, 1, "the input is not changed");
  // Another computer's fleet is left alone.
  assert.equal(withGrantedSeats(config, { host: "elsewhere", hostAgentId: GUEST_HOST, granted, bots: [ORCA_BOT] }).managed, false);
});

test("the service waits quietly for the admin, then asks to restart once a bot is approved (exit 76)", async () => {
  const b = guestHome();
  const srv = whoamiServer({ registered: { [b.x]: GUEST_HOST } });
  const config = JSON.parse(fs.readFileSync(b.cfgFile, "utf8"));
  const deps = { config, host: "testbox", fetchImpl: srv.fetchImpl, listBots: () => listBots({ run: fakeRun(), orcaCli: "/usr/bin/orca" }) };
  const current = await resolveGrantedSeats(deps);
  assert.deepEqual([current.state, current.granted], ["approved", []]);
  const logs = [];
  const waits = [];
  let changed = null;
  await watchGrants({
    ...deps, current, log: (l) => logs.push(l), firstMs: 1000, maxMs: 4000,
    sleep: async (ms) => {
      waits.push(ms);
      if (waits.length === 3) srv.grant(GUEST_HOST, BOT_GRANT);
    },
    onChange: async (res) => { changed = res; },
  });
  assert.deepEqual(waits, [1000, 2000, 4000]);
  assert.deepEqual(changed.added, ["Juniper"]);
  assert.notEqual(servedKey(changed.config, "testbox"), servedKey(current.config, "testbox"));
  assert.equal(RESTART_CODE, 76);
  // Two facts, each said once: why there is no link for the bots here, and the bot that was found.
  assert.ok(logs.length <= 2, "no line per try");
  // Already serving its bot: continuous discovery looks at Orca every 5m. Other bots here are not woken, so each look asks whoami once.
  const served = await resolveGrantedSeats(deps);
  const callsBefore = srv.calls.length;
  let polls = 0;
  let changes = 0;
  const ac = new AbortController();
  await watchGrants({
    ...deps,
    current: served,
    log: () => {},
    signal: ac.signal,
    discoveryMs: 50,
    sleep: async () => { if (++polls >= 3) ac.abort(); },
    onChange: async () => { changes++; },
  });
  assert.equal(srv.calls.length, callsBefore + 2, "bots here are not woken: one whoami per look, two looks");
  assert.equal(changes, 0);
  // A hand-made config (no init fleet) is never looked up.
  const hand = await resolveGrantedSeats({ ...deps, config: { ...config, fleets: [{ ...config.fleets[0], managed_by: undefined }] } });
  assert.equal(hand.state, "unmanaged");
});

test("granted list from mupot: ids checked, names stripped of control characters, duplicates dropped", async () => {
  const k = freshKey();
  const body = { ok: true, agent_id: GUEST_HOST, tenant: "mumega", granted: [
    { agent_id: BOT_AGENT, slug: "juniper", name: "Juni\nper", runtime: "claude-code (Orca bot Juniper)", token: "never-kept" },
    { agent_id: BOT_AGENT, slug: "dup", name: "dup", runtime: "" },
    { agent_id: "not an id!", slug: "x", name: "x", runtime: "" },
  ] };
  const r = await whoamiByKey({ api: "https://x", tenant: "mumega", key: k.key, fetchImpl: async () => json(200, body) });
  assert.deepEqual(r.granted, [{ agent_id: BOT_AGENT, slug: "juniper", name: "Juni per", runtime: "claude-code (Orca bot Juniper)" }]);
  // An older pot without the list: unknown, not empty.
  const old = await whoamiByKey({ api: "https://x", tenant: "mumega", key: k.key, fetchImpl: async () => json(200, { ok: true, agent_id: GUEST_HOST, tenant: "mumega" }) });
  assert.equal(old.granted, null);
});

// ── Gate round 2 (#38): pinned address, workspace-matched answers, labels that miss, reserved bots ──

test("only a plain https mupot address is signed for: no user part, no port, no path, no http", async () => {
  assert.equal(mupotOrigin("https://mupot.mumega.com"), "https://mupot.mumega.com");
  assert.equal(mupotOrigin("https://mupot.mumega.com/"), "https://mupot.mumega.com");
  assert.equal(mupotOrigin("https://Pot.Example:443"), "https://pot.example", "the default port is the origin");
  for (const bad of ["https://mupot.mumega.com@evil.example", "https://user:pw@pot.example", "https://@pot.example", "https://pot.example:8443", "http://pot.example", "https://pot.example/api", "https://pot.example?x=1", "https://pot.example#f", "pot.example", "https://pot .example", "", null]) {
    assert.equal(mupotOrigin(bad), null, String(bad));
  }
  // The signed lookup refuses such an address before any request.
  const k = freshKey();
  let calls = 0;
  const r = await whoamiByKey({ api: "https://mupot.mumega.com@evil.example", tenant: "mumega", key: k.key, fetchImpl: async () => (calls++, json(200, {})) });
  assert.deepEqual([r.ok, r.reason, r.retry, calls], [false, "bad_address", false, 0]);
});

test("init refuses an address with a user part (it would sign for another host), and sends nothing", async () => {
  for (const api of ["https://mupot.mumega.com@evil.example", "https://pot.example:8443", "http://pot.example"]) {
    const b = guestHome();
    let calls = 0;
    const io = makeTestIo();
    assert.equal(await main(["init", "--yes", "--no-service", "--api", api], { io, ...cliDeps(b.home, { fetchImpl: async () => (calls++, json(200, {})) }) }), 1, api);
    assert.match(io.text(), /is not a mupot address like https:\/\/mupot\.mumega\.com \(https, no user name, no port, no path\)/);
    assert.equal(calls, 0, `${api}: nothing is signed or sent`);
  }
  // A config edited by hand to such an address: the service and doctor send nothing either.
  const b = guestHome();
  const cfg = JSON.parse(fs.readFileSync(b.cfgFile, "utf8"));
  cfg.mupot_api_url = "https://mupot.mumega.com@evil.example";
  let calls = 0;
  const res = await resolveGrantedSeats({ config: cfg, host: "testbox", fetchImpl: async () => (calls++, json(200, {})), listBots: async () => ({ ok: true, bots: [ORCA_BOT] }) });
  assert.deepEqual([res.state, res.reason, calls], ["waiting", "bad_address", 0]);
});

test("an answer for another workspace binds nothing, even when its labels name a local bot", async () => {
  const b = guestHome();
  const k = loadHostKey(b.kf);
  const forged = async (url, init) => {
    const body = JSON.parse(init.body);
    assert.ok(crypto.verify(null, canonicalWhoamiMessage({ tenant: "mumega", x: body.x, ts: body.ts, nonce: body.nonce }), crypto.createPublicKey(k), Buffer.from(body.sig, "base64url")));
    return json(200, { ok: true, agent_id: GUEST_HOST, tenant: "another-workspace", granted: [BOT_GRANT] });
  };
  assert.equal((await whoamiByKey({ api: "https://mupot.mumega.com", tenant: "mumega", key: k, fetchImpl: forged })).reason, "malformed");
  const io = makeTestIo(["", "", "y"]);
  assert.equal(await main(["init", "--no-service"], { io, ...cliDeps(b.home, { fetchImpl: forged }) }), 0, io.text());
  const fleet = JSON.parse(fs.readFileSync(b.cfgFile, "utf8")).fleets[0];
  assert.deepEqual([fleet.host_agent_id, fleet.seats], [undefined, []]);
  const cfg = JSON.parse(fs.readFileSync(b.cfgFile, "utf8"));
  const res = await resolveGrantedSeats({ config: cfg, host: "testbox", fetchImpl: forged, listBots: async () => ({ ok: true, bots: [ORCA_BOT] }) });
  assert.equal(res.state, "waiting");
  assert.equal(servedKey(res.config, "testbox"), servedKey(cfg, "testbox"), "the service binds nothing either");
});

test("a runtime label naming a bot this computer lacks never falls through to another bot by name", async () => {
  const missing = { agent_id: "a1", slug: "scout", name: "Scout", runtime: "claude-code (Orca bot Juniper)" };
  const m = matchGrants([missing], [OTHER_BOT]);
  assert.deepEqual(m.matched, []);
  assert.deepEqual(m.ambiguous.map((x) => [x.agent.agent_id, x.labelMissing, x.choices.map((b) => b.name)]), [["a1", "Juniper", ["Scout"]]]);
  // The service skips it.
  const b = guestHome();
  const cfg = JSON.parse(fs.readFileSync(b.cfgFile, "utf8"));
  const out = withGrantedSeats(cfg, { host: "testbox", hostAgentId: GUEST_HOST, granted: [missing], bots: [OTHER_BOT] });
  assert.deepEqual([out.added, out.config.fleets[0].seats], [[], []]);
  // init asks, by name; --yes leaves it out and says why.
  const agent = { ...missing, agent_id: BOT_AGENT };
  const srv = whoamiServer({ registered: { [b.x]: GUEST_HOST }, grants: { [GUEST_HOST]: [agent] } });
  const scoutOnly = () => { const r = fakeRun(); return async (cmd, args) => (args[0] === "bot" && args.at(-1) !== "--help" ? { ok: true, code: 0, stdout: JSON.stringify({ ok: true, result: { bots: [OTHER_BOT] } }), stderr: "" } : r(cmd, args)); };
  const io = makeTestIo(["", "", "0", "y"]);
  assert.equal(await main(["init", "--no-service"], { io, ...cliDeps(b.home, { fetchImpl: srv.fetchImpl, run: scoutOnly() }) }), 0, io.text());
  assert.match(io.text(), /mupot says "Scout" runs as the Orca bot "Juniper", but no bot here has that name\.\n  Which Orca bot is "Scout"\?\n    1\) Scout\n    0\) none of these/);
  assert.deepEqual(JSON.parse(fs.readFileSync(b.cfgFile, "utf8")).fleets[0].seats, []);
  const io2 = makeTestIo();
  assert.equal(await main(["init", "--yes", "--no-service"], { io: io2, ...cliDeps(b.home, { fetchImpl: srv.fetchImpl, run: scoutOnly() }) }), 0, io2.text());
  assert.match(io2.text(), /no bot here has that name\. It is not woken here for now/);
  assert.deepEqual(JSON.parse(fs.readFileSync(b.cfgFile, "utf8")).fleets[0].seats, []);
  // Choosing it explicitly binds it.
  const io3 = makeTestIo(["", "", "1", "y"]);
  assert.equal(await main(["init", "--no-service"], { io: io3, ...cliDeps(b.home, { fetchImpl: srv.fetchImpl, run: scoutOnly() }) }), 0, io3.text());
  assert.deepEqual(JSON.parse(fs.readFileSync(b.cfgFile, "utf8")).fleets[0].seats.map((s) => [s.bot_id, s.mupot_agent_id]), [[OTHER_BOT.id, BOT_AGENT]]);
});

test("a bot a hand-made fleet already uses is never given a newly granted agent (service and init)", async () => {
  const b = guestHome();
  const cfg = JSON.parse(fs.readFileSync(b.cfgFile, "utf8"));
  const hand = { name: "hand", host: "testbox", mode: "live", seats: [{ seat: "scout-hand", mupot_agent_id: "33333333-4444-4555-8666-777777777777", delivery_kind: "bot", bot_id: OTHER_BOT.id, bot_name: "Scout", enabled: true }] };
  const config = { ...cfg, fleets: [hand, ...cfg.fleets] };
  const scoutAgent = { agent_id: "44444444-5555-4666-8777-888888888888", slug: "scout", name: "Scout", runtime: "" };
  const out = withGrantedSeats(config, { host: "testbox", hostAgentId: GUEST_HOST, granted: [scoutAgent, BOT_GRANT], bots: [OTHER_BOT, ORCA_BOT] });
  assert.deepEqual(out.config.fleets[1].seats.map((s) => [s.bot_id, s.mupot_agent_id]), [[ORCA_BOT.id, BOT_AGENT]]);
  assert.deepEqual(out.unmatched.map((a) => a.agent_id), [scoutAgent.agent_id]);
  // A disabled hand-made seat does not hold its bot.
  const off = { ...config, fleets: [{ ...hand, seats: [{ ...hand.seats[0], enabled: false }] }, ...cfg.fleets] };
  assert.deepEqual(withGrantedSeats(off, { host: "testbox", hostAgentId: GUEST_HOST, granted: [scoutAgent], bots: [OTHER_BOT] }).added, ["Scout"]);
  // init: the same, and an agent the hand-made fleet already wakes is left to it (no failure).
  fs.writeFileSync(b.cfgFile, JSON.stringify(config), { mode: 0o600 });
  const handAgent = { agent_id: hand.seats[0].mupot_agent_id, slug: "scout", name: "Scout", runtime: "" };
  const srv = whoamiServer({ registered: { [b.x]: GUEST_HOST }, grants: { [GUEST_HOST]: [scoutAgent, BOT_GRANT, handAgent] } });
  const io = makeTestIo(["", "", "y"]);
  assert.equal(await main(["init", "--no-service"], { io, ...cliDeps(b.home, { fetchImpl: srv.fetchImpl }) }), 0, io.text());
  const saved = JSON.parse(fs.readFileSync(b.cfgFile, "utf8"));
  assert.deepEqual(saved.fleets[0], hand, "the hand-made fleet is untouched");
  assert.deepEqual(saved.fleets[1].seats.map((s) => [s.bot_id, s.mupot_agent_id]), [[ORCA_BOT.id, BOT_AGENT]]);
  assert.match(io.text(), /"Scout" is already woken by your fleet "hand"; left as it is\./);
  assert.match(io.text(), /mupot lets this computer wake "Scout", but no Orca bot here has that name/);
});

test("doctor in Orca plugin mode says connect must run again for bots approved later", async () => {
  const b = guestHome();
  const cfg = JSON.parse(fs.readFileSync(b.cfgFile, "utf8"));
  delete cfg.serve;
  delete cfg.serve_lock;
  fs.writeFileSync(b.cfgFile, JSON.stringify(cfg), { mode: 0o600 });
  const srv = whoamiServer({ registered: { [b.x]: GUEST_HOST }, fallback: async () => json(200, []) });
  const io = makeTestIo();
  assert.equal(await main(["doctor"], { io, ...cliDeps(b.home, { fetchImpl: srv.fetchImpl }) }), 1);
  assert.match(io.text(), /In Orca plugin mode seatlink does not look up bots by itself: once they are approved, run seatlink connect --plugin\./);
  srv.grant(GUEST_HOST, BOT_GRANT);
  const io2 = makeTestIo();
  assert.equal(await main(["doctor"], { io: io2, ...cliDeps(b.home, { fetchImpl: srv.fetchImpl }) }), 1);
  assert.match(io2.text(), /Approved, and found by name: Juniper, but not in your config yet\.[\s\S]*Run seatlink connect --plugin to save them: in Orca plugin mode/);
});

for (const headless of [true, false]) {
  const command = headless ? "seatlink connect" : "seatlink connect --plugin";
  test(`doctor ${headless ? "with the background service" : "in Orca plugin mode"} says \`${command}\` for a bot it cannot find and for no bot`, async () => {
    const b = guestHome();
    const cfg = JSON.parse(fs.readFileSync(b.cfgFile, "utf8"));
    if (!headless) {
      delete cfg.serve;
      delete cfg.serve_lock;
    }
    const save = () => fs.writeFileSync(b.cfgFile, JSON.stringify(cfg), { mode: 0o600 });
    const doctor = async (granted) => {
      const srv = whoamiServer({ registered: { [b.x]: GUEST_HOST }, grants: { [GUEST_HOST]: granted }, fallback: async () => json(200, []) });
      const io = makeTestIo();
      await main(["doctor"], { io, ...cliDeps(b.home, { fetchImpl: srv.fetchImpl }) });
      return io.text();
    };
    save();
    const nobody = { agent_id: "44444444-5555-4666-8777-888888888888", slug: "nobody", name: "Nobody", runtime: "" };
    const byName = await doctor([nobody]);
    assert.ok(byName.includes(`Create or rename the bot in Orca, then run ${command}.`), byName);
    const byId = await doctor([{ ...nobody, orca_bot_id: "99999999-9999-4999-8999-999999999999" }]);
    assert.ok(byId.includes(`Restore the bot in Orca or re-approve it, then run ${command}.`), byId);
    // Approved, and the one bot is switched off in the config: nothing to add, nothing unmatched.
    cfg.fleets[0].seats = [{ seat: "juniper", mupot_agent_id: BOT_AGENT, delivery_kind: "bot", bot_id: ORCA_BOT.id, bot_name: ORCA_BOT.name, enabled: false }];
    save();
    const none = await doctor([{ ...nobody, slug: "juniper", name: ORCA_BOT.name }]);
    assert.ok(none.includes(`No bot is set up yet.`) && none.includes(`Run ${command}.`), none);
    if (headless) assert.doesNotMatch(`${byName}${byId}${none}`, /--plugin/);
  });
}

test("doctor: a bot allowed in mupot a moment ago is said to start within five minutes", async () => {
  const b = guestHome({ hostId: GUEST_HOST, seats: true });
  const scout = { agent_id: "44444444-5555-4666-8777-888888888888", slug: "scout", name: OTHER_BOT.name, runtime: "" };
  const doctor = async (granted, { serve = "headless" } = {}) => {
    const cfg = JSON.parse(fs.readFileSync(b.cfgFile, "utf8"));
    cfg.serve = serve;
    if (!serve) delete cfg.serve;
    fs.writeFileSync(b.cfgFile, JSON.stringify(cfg), { mode: 0o600 });
    const srv = whoamiServer({ registered: { [b.x]: GUEST_HOST }, grants: { [GUEST_HOST]: granted }, fallback: async (url, init) => (String(url).includes("/ticket") ? json(200, { ticket: "t", agents: JSON.parse(init.body).agents, refused: [] }) : json(200, [])) });
    const io = makeTestIo();
    await main(["doctor"], { io, ...cliDeps(b.home, { fetchImpl: srv.fetchImpl }) });
    return io.text();
  };
  const allowed = await doctor([BOT_GRANT, scout]);
  assert.match(allowed, /"Scout" is allowed in mupot and not woken yet: the background service starts it within five minutes/);
  assert.doesNotMatch(await doctor([BOT_GRANT]), /allowed in mupot and not/);
  assert.match(await doctor([BOT_GRANT, scout], { serve: null }), /"Scout" is allowed in mupot and not woken yet\.[\s\S]*Run seatlink connect --plugin\./);
});
