// 0.2.0: `seatlink init`, `seatlink doctor` (and --self-test), the host key, and the service
// status snapshot. Fakes only: no real mupot, Orca, systemctl or git.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { createHostKey, keyFileProblem, publicKeyX } from "../lib/setup/hostkey.mjs";
import { enrollmentRequest, buildConfig, MANAGED_BY } from "../lib/setup/init.mjs";
import { makeHealthWriter, readHealth, lastReceipts } from "../lib/health.mjs";
import { makeTestIo } from "../lib/setup/io.mjs";
import { main } from "../lib/setup/cli.mjs";
import { canonicalTicketMessage } from "../lib/channel.mjs";
import { whoamiServer } from "./fixtures/whoami-server.mjs";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "seatlink-init-"));
const NO_SIBLING = "/nonexistent/seatlink-test/fleets.json";
const A = "aaaaaaaa-1111-4111-8111-111111111111";
const B = "bbbbbbbb-2222-4222-8222-222222222222";
const HOST = "0f0e0d0c-1111-4222-8333-444455556666";
const BOTS = [
  { id: "cccccccc-3333-4333-8333-333333333333", name: "Helper", agent: "claude", paused: false },
  { id: "dddddddd-4444-4444-8444-444444444444", name: "Scout", agent: "codex", paused: false },
];
const HEADLESS = path.join(import.meta.dirname, "..", "run-headless.mjs");

function fakeRun({ bots = BOTS, extra = {} } = {}) {
  const calls = [];
  const run = async (cmd, args) => {
    const line = [cmd, ...args].join(" ");
    calls.push(line);
    if (args.at(-1) === "--help") return { ok: true, code: 0, stdout: "Usage: orca bot list [--json]", stderr: "" };
    if (args[0] === "bot" && args[1] === "list") return { ok: true, code: 0, stdout: JSON.stringify({ ok: true, result: { bots } }), stderr: "" };
    for (const [k, v] of Object.entries(extra)) if (line.startsWith(k)) return { ok: true, code: 0, stdout: "", stderr: "", ...v };
    if (cmd === "pgrep") return { ok: false, code: 1, stdout: "", stderr: "" };
    return { ok: true, code: 0, stdout: "", stderr: "" };
  };
  run.calls = calls;
  return run;
}

const noFetch = async () => {
  throw new Error("init must not call the network");
};

function deps(home, over = {}) {
  return { home, env: { HOME: home }, siblingConfig: NO_SIBLING, platform: "linux", uid: process.getuid(), hostName: "guestbox", orcaCli: "/usr/bin/orca", node: "/usr/bin/node", pluginDir: path.join(import.meta.dirname, ".."), stateDir: path.join(home, "state"), fetchImpl: noFetch, run: fakeRun(), ...over };
}

const cfgFile = (home) => path.join(home, ".config/orca-seatlink/fleets.json");
const keyFile = (home) => path.join(home, ".config/orca-seatlink/host-key.jwk");

test("host key: made here, mode 600 in a 700 folder, never overwritten, public x matches the private key", () => {
  const d = tmp();
  const f = path.join(d, "k", "host-key.jwk");
  const x = createHostKey(f);
  assert.equal(fs.statSync(f).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.dirname(f)).mode & 0o777, 0o700);
  assert.equal(publicKeyX(f), x);
  assert.equal(keyFileProblem(f), null);
  assert.throws(() => createHostKey(f), /EEXIST/);
  const jwk = JSON.parse(fs.readFileSync(f, "utf8"));
  assert.deepEqual(Object.keys(jwk).sort(), ["crv", "d", "kty", "x"]);
  // The signature verifies with the public x alone: what mupot stores.
  const msg = canonicalTicketMessage({ tenant: "t", host_agent_id: HOST, agents: [A], ts: 1, nonce: "n" });
  const sig = crypto.sign(null, msg, crypto.createPrivateKey({ key: jwk, format: "jwk" }));
  assert.ok(crypto.verify(null, msg, crypto.createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x }, format: "jwk" }), sig));
});

test("host key problems are named in plain words", () => {
  const d = tmp();
  assert.equal(keyFileProblem(path.join(d, "none")), "missing");
  const loose = path.join(d, "loose.jwk");
  createHostKey(loose);
  fs.chmodSync(loose, 0o644);
  assert.match(keyFileProblem(loose), /readable by others \(mode 644/);
  const link = path.join(d, "link.jwk");
  fs.symlinkSync(loose, link);
  assert.match(keyFileProblem(link), /symlink/);
  const junk = path.join(d, "junk.jwk");
  fs.writeFileSync(junk, "{}", { mode: 0o600 });
  assert.match(keyFileProblem(junk), /not an Ed25519/);
});

test("enrollment request: the admin's four calls in order, public key only, one grant per agent", () => {
  const r = enrollmentRequest({ host: "Guests-Mac", api: "https://mupot.mumega.com", tenant: "mumega", x: "PUBX", bots: [{ name: "one", agent_id: B }, { name: "two", agent_id: A }] });
  const order = ["create_agent", "mint_agent_token", "revoke_agent_token", "register_agent_key", "seat_event_grant"].map((k) => r.indexOf(k));
  assert.ok(order.every((i, n) => i > 0 && (n === 0 || i > order[n - 1])), order.join(","));
  assert.equal(r.match(/seat_event_grant \{/g).length, 2);
  assert.match(r, /public_key: "PUBX"/);
  assert.match(r, /slug: "guests-mac-orca-host"/);
  assert.match(r, /human mupot session/);
  assert.match(r, /never sees mail text/);
  assert.match(r, /Nothing to send back: this computer finds its host by itself/);
  assert.doesNotMatch(r, /seatlink init --host-id/, "the admin never has to send an id back");
  const known = enrollmentRequest({ host: "h", api: "https://x", tenant: "t", x: "PUBX", bots: [{ name: "one", agent_id: B }], hostId: HOST });
  assert.doesNotMatch(known, /create_agent|mint_agent_token|<HOST ID>/);
  assert.match(known, new RegExp(`host_agent_id: "${HOST}"`));
});

test("buildConfig: replaces only the managed fleet; every other fleet stays byte-identical; seat names never collide", () => {
  const other = { name: "server-channel", host: "server", mode: "live", transport: "channel", host_agent_id: "eeeeeeee-5555-4555-8555-555555555555", host_key_file: "/k", seats: [{ seat: "helper", mupot_agent_id: "11111111-1111-4111-8111-111111111111", delivery_kind: "bot", bot_id: "x" }] };
  const old = { mupot_api_url: "https://mupot.mumega.com", mupot_tenant: "mumega", fleets: [other, { name: "seatlink-old", managed_by: MANAGED_BY, seats: [] }] };
  const before = JSON.stringify(other);
  const { config, isNew } = buildConfig({ old, api: "https://mupot.mumega.com", tenant: "mumega", host: "guestbox", hostId: HOST, keyFile: "/k2", bots: [{ name: "Helper", bot_id: "b1", harness: "claude", agent_id: A }], fleetName: "seatlink-guestbox" });
  assert.equal(isNew, false);
  assert.equal(JSON.stringify(config.fleets[0]), before);
  assert.equal(config.fleets.length, 2);
  assert.equal(config.fleets[1].seats[0].seat, "helper-guestbox", "helper is taken by the other fleet");
  assert.equal(config.serve, undefined, "an existing config's server choice is not changed by init");
  const fresh = buildConfig({ old: null, api: "https://x", tenant: "t", host: "h", hostId: null, keyFile: "/k", bots: [], fleetName: "f" });
  assert.deepEqual([fresh.config.serve, fresh.config.serve_lock, fresh.config.config_version], ["headless", true, 1]);
  assert.equal(fresh.config.fleets[0].host_agent_id, undefined);
});

test("init (scripted): makes the key, writes one managed fleet, asks mupot once (signed, not yet approved), shows ONE code, never shows the private key", async () => {
  const home = tmp();
  const io = makeTestIo();
  const srv = whoamiServer({ tenant: "mumega" });
  const code = await main(["init", "--yes", "--bot", `Helper=${A}`, "--no-service"], { io, ...deps(home, { fetchImpl: srv.fetchImpl }) });
  assert.equal(code, 0, io.text());
  const cfg = JSON.parse(fs.readFileSync(cfgFile(home), "utf8"));
  const [fleet] = cfg.fleets;
  assert.equal(fleet.managed_by, MANAGED_BY);
  assert.equal(fleet.host, "guestbox");
  assert.equal(fleet.host_agent_id, undefined);
  assert.deepEqual(fleet.seats[0], { seat: "helper", harness: "claude", mupot_agent_id: A, delivery_kind: "bot", bot_id: BOTS[0].id, bot_name: "Helper", bot_mail_type: "handoff", inbox_mode: "attached", enabled: true });
  assert.equal(fs.statSync(cfgFile(home)).mode & 0o777, 0o600);
  const d = JSON.parse(fs.readFileSync(keyFile(home), "utf8")).d;
  assert.ok(!io.text().includes(d), "the private key is never printed");
  assert.ok(!fs.readFileSync(cfgFile(home), "utf8").includes(d));
  const req = fs.readFileSync(path.join(home, ".config/orca-seatlink/enrollment-request.txt"), "utf8");
  assert.ok(!req.includes(d));
  assert.match(req, new RegExp(publicKeyX(keyFile(home))));
  // One signed lookup, public data only: no bearer, no redirect, no private key.
  assert.equal(srv.calls.length, 1);
  assert.equal(srv.calls[0].url, "https://mupot.mumega.com/api/fleet/events/whoami");
  assert.equal(srv.calls[0].redirect, "manual");
  assert.equal(srv.calls[0].headers.Authorization, undefined);
  assert.deepEqual(Object.keys(srv.calls[0].body).sort(), ["nonce", "sig", "ts", "x"]);
  assert.ok(!JSON.stringify(srv.calls).includes(d));
  // Plain words: the one code, no host id, no question about one.
  assert.match(io.text(), /Waiting for mupot to approve this computer\./);
  assert.match(io.text(), new RegExp(`Send this code to your admin: ${publicKeyX(keyFile(home))}`));
  assert.doesNotMatch(io.text(), /host id|--host-id|HOST ID/i);
  assert.ok(!io.text().includes(A), "no uuid unless --verbose");
});

test("init (interactive): no id is typed — approved agents map to Orca bots by name; a re-run keeps the key and the bots", async () => {
  const home = tmp();
  const srv = whoamiServer({ grants: { [HOST]: [{ agent_id: B, slug: "scout", name: "Scout", runtime: "" }] } });
  const svc = { extra: { "systemctl --user show -p LoadState": { stdout: "not-found\n" } } };
  // First run: not approved yet. Enter for the address and workspace, then save.
  const io = makeTestIo(["", "", "y"]);
  assert.equal(await main(["init"], { io, ...deps(home, { run: fakeRun(svc), fetchImpl: srv.fetchImpl }) }), 0, io.text());
  const x1 = publicKeyX(keyFile(home));
  assert.doesNotMatch(io.text(), /agent id/i);
  let cfg = JSON.parse(fs.readFileSync(cfgFile(home), "utf8"));
  assert.deepEqual(cfg.fleets[0].seats, [], "no bot until mupot approves one");
  // The admin registers the key and grants Scout's agent. The re-run finds both by itself.
  srv.register(x1, HOST);
  const io2 = makeTestIo(["", "", "y"]);
  const run = fakeRun(svc);
  assert.equal(await main(["init"], { io: io2, ...deps(home, { run, fetchImpl: srv.fetchImpl }) }), 0, io2.text());
  cfg = JSON.parse(fs.readFileSync(cfgFile(home), "utf8"));
  assert.equal(cfg.fleets.length, 1);
  assert.equal(cfg.fleets[0].host_agent_id, HOST);
  assert.deepEqual(cfg.fleets[0].seats.map((s) => [s.bot_name, s.bot_id, s.mupot_agent_id]), [["Scout", BOTS[1].id, B]]);
  assert.equal(publicKeyX(keyFile(home)), x1, "the key is kept");
  assert.match(io2.text(), /Using the key you already have/);
  assert.match(io2.text(), /Seatlink will wake: Scout/);
  assert.ok(!io2.text().includes(B) && !io2.text().includes(HOST), "no id on screen");
  assert.ok(run.calls.some((c) => c.startsWith("systemctl --user restart mupot-seatlink.service")), "the re-run restarts the service");
});

test("init asks only when two Orca bots could be the same agent, by bot name, never an id", async () => {
  const home = tmp();
  const bots = [BOTS[0], { id: "eeeeeeee-5555-4555-8555-555555555555", name: "helper", agent: "codex", paused: false }];
  const srv = whoamiServer({ grants: { [HOST]: [{ agent_id: A, slug: "helper", name: "Helper", runtime: "" }] } });
  fs.mkdirSync(path.dirname(keyFile(home)), { recursive: true });
  srv.register(createHostKey(keyFile(home)), HOST);
  const io = makeTestIo(["", "", "2", "y"]);
  assert.equal(await main(["init", "--no-service"], { io, ...deps(home, { run: fakeRun({ bots }), fetchImpl: srv.fetchImpl }) }), 0, io.text());
  assert.match(io.text(), /Which Orca bot is "Helper"\?\n    1\) Helper\n    2\) helper\n    0\) none of these/);
  assert.ok(!io.text().includes(A) && !io.text().includes(bots[1].id), "choices by name only");
  const seat = JSON.parse(fs.readFileSync(cfgFile(home), "utf8")).fleets[0].seats[0];
  assert.deepEqual([seat.bot_id, seat.mupot_agent_id], [bots[1].id, A]);
  // --yes never guesses: the ambiguous agent is left out, said in plain words.
  const io2 = makeTestIo();
  fs.rmSync(cfgFile(home));
  assert.equal(await main(["init", "--yes", "--no-service"], { io: io2, ...deps(home, { run: fakeRun({ bots }), fetchImpl: srv.fetchImpl }) }), 0, io2.text());
  assert.match(io2.text(), /More than one Orca bot could be "Helper" \(Helper, helper\)/);
  assert.deepEqual(JSON.parse(fs.readFileSync(cfgFile(home), "utf8")).fleets[0].seats, []);
});

test("init refuses: a bad agent id, an unknown bot, an agent another fleet already wakes, a key readable by others", async () => {
  const home = tmp();
  let io = makeTestIo();
  assert.equal(await main(["init", "--yes", "--bot", "Helper=not-a-uuid"], { io, ...deps(home) }), 1);
  assert.match(io.text(), /is not a mupot agent id/);
  assert.match(io.text(), /Leave out --bot/);
  io = makeTestIo();
  assert.equal(await main(["init", "--yes", "--bot", `Nobody=${A}`], { io, ...deps(home) }), 1);
  assert.match(io.text(), /no Orca bot "Nobody"/);
  fs.mkdirSync(path.dirname(cfgFile(home)), { recursive: true });
  fs.writeFileSync(cfgFile(home), JSON.stringify({ fleets: [{ name: "hand", host: "guestbox", mode: "live", seats: [{ seat: "s", mupot_agent_id: A, enabled: true }] }] }));
  io = makeTestIo();
  assert.equal(await main(["init", "--yes", "--bot", `Helper=${A}`], { io, ...deps(home) }), 1);
  assert.match(io.text(), /already woken by seat "s"/);
  fs.rmSync(cfgFile(home));
  // The key is made before any bot is looked at, so it exists by now.
  if (!fs.existsSync(keyFile(home))) {
    fs.mkdirSync(path.dirname(keyFile(home)), { recursive: true });
    createHostKey(keyFile(home));
  }
  fs.chmodSync(keyFile(home), 0o644);
  const before = fs.readFileSync(keyFile(home), "utf8");
  io = makeTestIo();
  assert.equal(await main(["init", "--yes", "--bot", `Helper=${A}`], { io, ...deps(home) }), 1);
  assert.match(io.text(), /chmod 600/);
  assert.equal(fs.readFileSync(keyFile(home), "utf8"), before, "an existing key is never replaced");
  assert.ok(!fs.existsSync(cfgFile(home)));
});

test("init says plainly when Orca is not reachable", async () => {
  const home = tmp();
  const io = makeTestIo();
  const run = async () => ({ ok: false, code: "ENOENT", stdout: "", stderr: "" });
  assert.equal(await main(["init", "--yes"], { io, ...deps(home, { run }) }), 1);
  assert.match(io.text(), /orca command was not found/);
  assert.match(io.text(), /in a terminal inside Orca, where `orca` works/);
  assert.match(io.text(), /Who acts: you/);
});

// A configured guest: host id, key, two bots, service installed and running.
function guest({ health = true, receipts = [] } = {}) {
  const home = tmp();
  const kf = keyFile(home);
  createHostKey(kf);
  const config = { config_version: 1, serve: "headless", serve_lock: true, mupot_api_url: "https://mupot.test", mupot_tenant: "mumega", fleets: [{ name: "seatlink-guestbox", managed_by: MANAGED_BY, host: "guestbox", mode: "live", transport: "channel", auth_mode: "oauth-harness", host_agent_id: HOST, host_key_file: kf,
    seats: [
      { seat: "helper", harness: "claude", mupot_agent_id: A, delivery_kind: "bot", bot_id: BOTS[0].id, bot_name: "Helper", bot_mail_type: "handoff", inbox_mode: "attached", enabled: true },
      { seat: "scout", harness: "codex", mupot_agent_id: B, delivery_kind: "bot", bot_id: BOTS[1].id, bot_name: "Scout", bot_mail_type: "handoff", inbox_mode: "attached", enabled: true },
    ] }] };
  fs.writeFileSync(cfgFile(home), JSON.stringify(config), { mode: 0o600 });
  const state = path.join(home, "state");
  fs.mkdirSync(state, { recursive: true });
  fs.mkdirSync(path.join(home, ".config/systemd/user"), { recursive: true });
  fs.writeFileSync(path.join(home, ".config/systemd/user/mupot-seatlink.service"), "# seatlink-managed-by: seatlink service install\n");
  if (health) fs.writeFileSync(path.join(state, "service-status.json"), JSON.stringify({ version: "0.2.0", at: new Date().toISOString(), seats: [{ seat: "helper", transport: "open" }, { seat: "scout", transport: "refused:not_granted" }] }));
  fs.writeFileSync(path.join(state, "receipts.jsonl"), receipts.map((r) => JSON.stringify(r)).join("\n") + (receipts.length ? "\n" : ""));
  return { home, state, kf };
}

const svcRun = () => fakeRun({ extra: { "systemctl --user is-active": { stdout: "active\n" }, "systemctl --user show": { stdout: "321\n" } } });

test("doctor: per bot — Orca, sign-in, granted, stream, last wake — and each failure names the next step and who acts", async () => {
  const { home, kf } = guest({ receipts: [{ kind: "notified", agent: A, seat: "helper", at: new Date(Date.now() - 120_000).toISOString() }] });
  const seen = [];
  const fetchImpl = async (url, init) => {
    if (url.startsWith("https://api.github.com/")) return new Response(JSON.stringify([]), { status: 200, headers: { "content-type": "application/json" } });
    seen.push({ url, body: JSON.parse(init.body), redirect: init.redirect, headers: init.headers });
    return new Response(JSON.stringify({ ticket: "SECRET-TICKET-123", agents: [A], refused: [{ agent: B, reason: "not_granted" }] }), { status: 200, headers: { "content-type": "application/json" } });
  };
  const io = makeTestIo();
  const code = await main(["doctor"], { io, ...deps(home, { run: svcRun(), fetchImpl }) });
  const out = io.text();
  assert.equal(code, 1, out);
  assert.equal(seen.length, 2, "one signed ticket request per host identity, and whoami once since a bot was turned away");
  assert.match(seen[1].url, /\/whoami$/);
  assert.equal(seen[0].url, "https://mupot.test/api/fleet/events/ticket");
  assert.equal(seen[0].redirect, "manual");
  assert.equal(seen[0].headers.Authorization, undefined, "no bearer is ever sent");
  assert.deepEqual(seen[0].body.agents.sort(), [A, B].sort());
  assert.equal(seen[0].body.host_agent_id, HOST);
  assert.ok(!out.includes("SECRET-TICKET-123"), "the ticket is never printed");
  assert.ok(!out.includes(JSON.parse(fs.readFileSync(kf, "utf8")).d), "the private key is never printed");
  assert.match(out, /Background service running \(pid 321\)/);
  assert.match(out, /Bot "Helper"[\s\S]*Orca knows this bot \(Helper\)[\s\S]*boot_context[\s\S]*✓ Granted[\s\S]*✓ Stream open[\s\S]*Last wake: .*\(2 min ago\)/);
  assert.match(out, /Bot "Scout"[\s\S]*✗ mupot has no wake grant[\s\S]*press Set up wake, then Confirm[\s\S]*Who acts: the bot's owner[\s\S]*✗ Stream not open \(refused:not_granted\)/);
  assert.match(out, /2 things need attention/);
});

test("doctor: an unregistered key gets the code to send (the exact admin call with --verbose); --offline sends nothing", async () => {
  const { home, kf } = guest();
  const fetchImpl = async () => new Response("", { status: 401, headers: { "content-type": "application/json" } });
  let io = makeTestIo();
  await main(["doctor"], { io, ...deps(home, { run: svcRun(), fetchImpl }) });
  assert.match(io.text(), new RegExp(`Send this code to your admin: ${publicKeyX(kf)}`));
  assert.ok(!io.text().includes(HOST), "no host id without --verbose");
  assert.match(io.text(), /Granted: not known until mupot approves this computer/);
  io = makeTestIo();
  await main(["doctor", "--verbose"], { io, ...deps(home, { run: svcRun(), fetchImpl }) });
  assert.match(io.text(), new RegExp(`register_agent_key \\{ agent: "${HOST}", public_key: "${publicKeyX(kf)}" \\}`));
  io = makeTestIo();
  const run = svcRun();
  await main(["doctor", "--offline"], { io, ...deps(home, { run, fetchImpl: noFetch }) });
  assert.match(io.text(), /not checked \(--offline\)/);
  assert.match(io.text(), /not checked for updates: --offline/);
});

test("doctor: no config, or a config for another computer, says run seatlink connect", async () => {
  const home = tmp();
  let io = makeTestIo();
  assert.equal(await main(["doctor", "--offline"], { io, ...deps(home) }), 1);
  assert.match(io.text(), /no config yet[\s\S]*Run: seatlink connect/);
  const g = guest();
  io = makeTestIo();
  assert.equal(await main(["doctor", "--offline"], { io, ...deps(g.home, { hostName: "other-mac" }) }), 1);
  assert.match(io.text(), /No bot in your config is set up for this computer \("other-mac"\); the config names guestbox/);
});

function clock() {
  let t = Date.now();
  return { now: () => t, advance: (ms) => (t += ms) };
}

test("self-test with --token-file: sends one ack-kind test mail, then waits for hinted → notified for that message", async () => {
  const { home, state } = guest({ health: true });
  // Make doctor green first: both bots granted and open.
  fs.writeFileSync(path.join(state, "service-status.json"), JSON.stringify({ at: new Date().toISOString(), seats: [{ seat: "helper", transport: "open" }, { seat: "scout", transport: "open" }] }));
  const tok = path.join(home, "tok");
  fs.writeFileSync(tok, "sk-test-token-abcdef", { mode: 0o600 });
  const sent = [];
  const fetchImpl = async (url, init) => {
    if (url.endsWith("/api/fleet/events/ticket")) return new Response(JSON.stringify({ ticket: "t", agents: [A, B], refused: [] }), { status: 200, headers: { "content-type": "application/json" } });
    const body = JSON.parse(init.body);
    sent.push(body.params);
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { structuredContent: { id: "msg-777" } } }), { status: 200, headers: { "content-type": "application/json" } });
  };
  const c = clock();
  let step = 0;
  const sleep = async (ms) => {
    c.advance(ms);
    step++;
    const rf = path.join(state, "receipts.jsonl");
    const at = new Date(c.now()).toISOString();
    if (step === 2) fs.appendFileSync(rf, JSON.stringify({ kind: "hinted", agent: A, id: "msg-777", seq: 9, at }) + "\n");
    // An unrelated wake for the same agent first (another batch): it must not count.
    if (step === 3) fs.appendFileSync(rf, JSON.stringify({ kind: "notified", agent: A, ids: ["other"], min_seq: 3, max_seq: 4, at }) + "\n");
    if (step === 4) fs.appendFileSync(rf, JSON.stringify({ kind: "notified", agent: A, ids: ["msg-777"], min_seq: 9, max_seq: 9, turn_started: false, at }) + "\n");
  };
  const io = makeTestIo();
  const code = await main(["doctor", "--self-test", "helper", "--token-file", tok], { io, ...deps(home, { run: svcRun(), fetchImpl, sleep, now: c.now }) });
  assert.equal(code, 0, io.text());
  assert.equal(sent.length, 1);
  assert.equal(sent[0].name, "send");
  assert.equal(sent[0].arguments.to, A);
  assert.equal(sent[0].arguments.kind, "ack", "no reply is owed");
  assert.match(sent[0].arguments.request_id, /^seatlink-self-test:[0-9a-f]{12}$/);
  assert.match(io.text(), /mupot told seatlink about the mail \(seq 9\)/);
  assert.match(io.text(), /Self-test passed/);
  assert.match(io.text(), /sees Orca's acceptance, not the turn itself/);
  assert.equal(step, 4, "the unrelated wake did not end the wait");
  assert.ok(!io.text().includes("sk-test-token-abcdef"));
});

test("self-test without a token asks you to send the mail, and on timeout says which half failed", async () => {
  const { home, state } = guest();
  fs.writeFileSync(path.join(state, "service-status.json"), JSON.stringify({ at: new Date().toISOString(), seats: [{ seat: "helper", transport: "open" }, { seat: "scout", transport: "open" }] }));
  const fetchImpl = async () => new Response(JSON.stringify({ ticket: "t", agents: [A, B], refused: [] }), { status: 200, headers: { "content-type": "application/json" } });
  const c = clock();
  let io = makeTestIo();
  assert.equal(await main(["doctor", "--self-test", "Helper", "--timeout", "30"], { io, ...deps(home, { run: svcRun(), fetchImpl, sleep: async (ms) => c.advance(ms), now: c.now }) }), 1);
  assert.match(io.text(), new RegExp(`send one mupot message to agent ${A}`));
  assert.match(io.text(), /mupot did not tell seatlink about new mail/);
  // Hinted, but Orca never accepted the wake.
  const c2 = clock();
  fs.appendFileSync(path.join(state, "receipts.jsonl"), JSON.stringify({ kind: "hinted", agent: A, id: "m", seq: 3, at: new Date(c2.now() + 1).toISOString() }) + "\n");
  io = makeTestIo();
  assert.equal(await main(["doctor", "--self-test", "helper", "--timeout", "30"], { io, ...deps(home, { run: svcRun(), fetchImpl, sleep: async (ms) => c2.advance(ms), now: c2.now }) }), 1);
  assert.match(io.text(), /heard about the mail, but Orca did not accept the wake/);
});

test("status snapshot: only the status words, never a terminal handle or secret; rewritten on change or once a minute", () => {
  const writes = [];
  let t = 0;
  let rows = [{ seat: "helper", fleet: "f", mode: "live", via: "channel", transport: "open", weld: "grant", pending: 0, terminal: "term_secret", delivery_kind: "bot", bot: "b1" }];
  const service = { status: () => rows, seats: new Map([["helper", { agent: A }]]) };
  const w = makeHealthWriter({ service, version: "0.2.0", now: () => t, write: (f, v) => writes.push(v) });
  assert.equal(w.tick(), true);
  assert.equal(w.tick(), false, "same state within a minute: not rewritten");
  t = 61_000;
  assert.equal(w.tick(), true);
  rows = [{ ...rows[0], transport: "closed" }];
  t = 62_000;
  assert.equal(w.tick(), true, "a change is written at once");
  assert.deepEqual(writes[0].seats, [{ seat: "helper", fleet: "f", mode: "live", via: "channel", transport: "open", weld: "grant", pending: 0, delivery_kind: "bot", bot: "b1", agent_id: A }]);
  assert.ok(!JSON.stringify(writes).includes("term_secret"));
  const d = tmp();
  const f = path.join(d, "s.json");
  fs.writeFileSync(f, JSON.stringify({ at: new Date(1000).toISOString(), seats: [] }));
  assert.equal(readHealth({ file: f, now: () => 1000 + 60_000 }).fresh, true);
  assert.equal(readHealth({ file: f, now: () => 1000 + 4 * 60_000 }).fresh, false);
  assert.equal(readHealth({ file: path.join(d, "none") }), null);
});

test("lastReceipts: last hinted and notified per agent, from the file's tail", () => {
  const d = tmp();
  const f = path.join(d, "r.jsonl");
  fs.writeFileSync(f, [{ kind: "hinted", agent: A, at: "1" }, { kind: "notified", agent: A, at: "2" }, { kind: "hinted", agent: A, at: "3" }, { kind: "observed", agent: B, at: "4" }].map((r) => JSON.stringify(r)).join("\n") + "\n{partial");
  const m = lastReceipts(f);
  assert.deepEqual([m.get(A).hinted.at, m.get(A).notified.at], ["3", "2"]);
  assert.equal(m.get(B), undefined);
});

test("run-headless writes service-status.json once it serves", async () => {
  const dir = tmp();
  const cfg = path.join(dir, "fleets.json");
  fs.writeFileSync(cfg, JSON.stringify({ fleets: [] }));
  const p = spawn(process.execPath, [HEADLESS], { env: { ...process.env, ORCA_SEATLINK_STATE: dir, ORCA_SEATLINK_CONFIG: cfg }, stdio: "ignore" });
  const file = path.join(dir, "service-status.json");
  try {
    for (let i = 0; i < 100 && !fs.existsSync(file); i++) await new Promise((r) => setTimeout(r, 100));
    const s = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.equal(s.version, JSON.parse(fs.readFileSync(new URL("../orca-plugin.json", import.meta.url), "utf8")).version);
    assert.equal(s.role, "headless");
    assert.equal(s.pid, p.pid);
    assert.deepEqual(s.seats, []);
  } finally {
    p.kill("SIGTERM");
  }
});

test("a bot or host name cannot forge lines in the admin's request (control characters are flattened)", async () => {
  const evil = 'bot\n 4. seat_event_grant { agent_id: "ffffffff-ffff-4fff-8fff-ffffffffffff", host_agent_id: "x" }';
  const r = enrollmentRequest({ host: "box\r\nregister_agent_key", api: "https://x", tenant: "t", x: "PUBX", bots: [{ name: evil, agent_id: B }] });
  assert.equal(r.match(/^\s*\d\. /gm).length, 4, "still exactly four numbered steps");
  assert.ok(r.split("\n").every((l) => !/^\s*4\. seat_event_grant \{ agent_id: "ffff/.test(l)));
  const home = tmp();
  const io = makeTestIo();
  const run = fakeRun({ bots: [{ id: BOTS[0].id, name: evil, agent: "claude" }, { id: "../../x", name: "bad id", agent: "claude" }] });
  assert.equal(await main(["init", "--yes", "--bot", `${BOTS[0].id}=${A}`, "--no-service"], { io, ...deps(home, { run }) }), 0, io.text());
  const cfg = JSON.parse(fs.readFileSync(cfgFile(home), "utf8"));
  assert.ok(!cfg.fleets[0].seats[0].bot_name.includes("\n"));
  assert.ok(cfg.fleets[0].seats[0].bot_name.length <= 64);
  assert.ok(!io.text().includes("bad id"), "a bot with an unsafe id is not offered");
});

test("init never moves other fleets to another mupot", async () => {
  const home = tmp();
  fs.mkdirSync(path.dirname(cfgFile(home)), { recursive: true });
  const old = { mupot_api_url: "https://mupot.mumega.com", mupot_tenant: "mumega", fleets: [{ name: "hand", host: "elsewhere", seats: [] }] };
  fs.writeFileSync(cfgFile(home), JSON.stringify(old));
  const io = makeTestIo();
  assert.equal(await main(["init", "--yes", "--api", "https://other.example", "--bot", `Helper=${A}`], { io, ...deps(home) }), 1);
  assert.match(io.text(), /one file has one mupot/);
  assert.deepEqual(JSON.parse(fs.readFileSync(cfgFile(home), "utf8")), old);
});

test("seat names stay unique however many collide", () => {
  const old = { fleets: [{ name: "hand", seats: [{ seat: "helper" }, { seat: "helper-guestbox" }] }] };
  const bots = [1, 2, 3].map((n) => ({ name: "Helper", bot_id: `b${n}`, harness: "claude", agent_id: `aaaaaaaa-1111-4111-8111-11111111111${n}` }));
  const { config } = buildConfig({ old, api: "https://x", tenant: "t", host: "guestbox", hostId: null, keyFile: "/k", bots, fleetName: "f" });
  const names = config.fleets.flatMap((f) => f.seats.map((s) => s.seat));
  assert.equal(new Set(names).size, names.length, names.join(","));
});

test("the host key goes only into a folder this user owns", { skip: process.getuid?.() === 0 || fs.statSync("/").uid === process.getuid?.() ? "no foreign-owned folder to try" : false }, () => {
  // "/" belongs to root: making the key directly in it is refused before anything is written.
  const f = `/seatlink-test-never-created-${process.pid}.jwk`;
  assert.throws(() => createHostKey(f), /belongs to another user/);
  assert.ok(!fs.existsSync(f));
});

test("the config is never copied or overwritten through a symlink", async () => {
  const { writeConfigFile } = await import("../lib/config-file.mjs");
  const d = tmp();
  const secret = path.join(d, "secret");
  fs.writeFileSync(secret, "PRIVATE");
  const f = path.join(d, "fleets.json");
  fs.symlinkSync(secret, f);
  assert.throws(() => writeConfigFile(f, { fleets: [] }), /not a regular file/);
  assert.ok(!fs.existsSync(`${f}.bak`));
  assert.equal(fs.readFileSync(secret, "utf8"), "PRIVATE");
  fs.rmSync(f);
  fs.writeFileSync(f, "{}", { mode: 0o644 });
  writeConfigFile(f, { fleets: [] });
  assert.equal(fs.statSync(`${f}.bak`).mode & 0o777, 0o600);
});

test("doctor: a pending stream in the first half minute is a start, not a fault; later it is one", async () => {
  const fetchImpl = async (url) => new Response(JSON.stringify(url.endsWith("/ticket") ? { ticket: "t", agents: [A, B], refused: [] } : []), { status: 200, headers: { "content-type": "application/json" } });
  for (const [ageMs, early] of [[5_000, true], [31_000, false]]) {
    const { home, state } = guest();
    fs.writeFileSync(path.join(state, "service-status.json"), JSON.stringify({ at: new Date().toISOString(), started_at: new Date(Date.now() - ageMs).toISOString(), seats: [{ seat: "helper", transport: "pending" }, { seat: "scout", transport: "pending" }] }));
    const io = makeTestIo();
    const code = await main(["doctor", "--offline"], { io, ...deps(home, { stateDir: state, run: svcRun(), fetchImpl, hostName: "guestbox" }) });
    if (early) {
      assert.equal(code, 0, io.text());
      assert.equal(io.text().match(/just started, the connection is being made; look again in half a minute/g)?.length, 2);
      assert.doesNotMatch(io.text(), /needs? attention/);
    } else {
      assert.equal(code, 1, io.text());
      assert.match(io.text(), /✗ Stream not open \(pending\)/);
    }
  }
});

test("doctor: a bot ended and allowed again is said to start by itself, with no restart asked for", async () => {
  const { home, state } = guest();
  fs.writeFileSync(path.join(state, "service-status.json"), JSON.stringify({ at: new Date().toISOString(), seats: [{ seat: "helper", transport: "open" }, { seat: "scout", transport: "refused:revoked:grant_revoked" }] }));
  const fetchImpl = async (url) => (String(url).endsWith("/api/fleet/events/ticket") ? new Response(JSON.stringify({ ticket: "t", agents: [A, B], refused: [] }), { status: 200, headers: { "content-type": "application/json" } }) : new Response("[]", { status: 200, headers: { "content-type": "application/json" } }));
  const io = makeTestIo();
  await main(["doctor"], { io, ...deps(home, { run: svcRun(), fetchImpl }) });
  assert.match(io.text(), /Bot "Scout"[\s\S]*Stream: allowed in mupot again; the background service starts it within five minutes\./);
  assert.doesNotMatch(io.text(), /seatlink service restart/);
});
