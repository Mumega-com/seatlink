// A bot that stands in the config, for which mupot says this computer has no permission, is not woken
// yet: the service asks for it like for any new bot. First end to end with the real service program,
// then the cases where it must not ask.
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { approvalServer } from "./fixtures/approval-server.mjs";
import { aid, bot, grant, seat, world } from "./fixtures/computer.mjs";
import { createHostKey, publicKeyX } from "../lib/setup/hostkey.mjs";
import { MANAGED_BY } from "../lib/grant-seats.mjs";
import { planReload, watchGrantReload } from "../lib/grant-reload.mjs";

const HOST_ID = "11111111-2222-4333-8444-555555555555";
const AGENT = aid(1);
const ROOT = path.join(import.meta.dirname, "..");
const until = async (what, ms) => {
  for (const end = Date.now() + ms; !what(); ) {
    if (Date.now() > end) return false;
    await new Promise((r) => setTimeout(r, 50));
  }
  return true;
};

async function mupot(x) {
  const pot = approvalServer({ tenant: "mumega", publicOrigin: "https://mupot.mumega.com", allowAddBots: true });
  pot.register(x, HOST_ID);
  const hints = [];
  const tickets = {};
  const granted = new Set();
  const asked = [];
  const server = http.createServer(async (req, res) => {
    let body = "";
    for await (const c of req) body += c;
    const u = new URL(req.url, "http://hub");
    const json = (o) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
    if (u.pathname === "/admin/ticket") return json(tickets[u.searchParams.get("t")] ?? []);
    if (u.pathname === "/admin/hints") return json(hints.filter((h) => h.seq > Number(u.searchParams.get("since"))));
    if (u.pathname === "/pot/api/fleet/events/ticket") {
      const { agents } = JSON.parse(body);
      const ok = agents.filter((a) => granted.has(a));
      const ticket = `tk-${crypto.randomUUID()}`;
      tickets[ticket] = ok;
      return json({ ticket, agents: ok, refused: agents.filter((a) => !granted.has(a)).map((agent) => ({ agent, reason: "not_granted" })) });
    }
    if (!u.pathname.startsWith("/pot/")) return void res.writeHead(404).end();
    if (u.pathname.endsWith("approval-request")) asked.push(JSON.parse(body).bots);
    const r = await pot.fetchImpl(`https://mupot.mumega.com${u.pathname.slice(4)}`, { method: req.method, headers: req.headers, body });
    res.writeHead(r.status, { "content-type": "application/json" });
    res.end(await r.text());
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  server.unref();
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    asked,
    // Set up wake, Confirm, on the bot's page.
    approve: () => { granted.add(AGENT); pot.whoami.grant(HOST_ID, { agent_id: AGENT, slug: "alpha", name: "Alpha", runtime: "claude-code", orca_bot_id: null }); },
    sendMail: () => hints.push({ id: `m-${hints.length + 1}`, seq: hints.length + 1, agent: AGENT, kind: "message", from_agent: "someone", created_at: new Date().toISOString() }),
    close: () => { server.closeAllConnections(); server.close(); },
  };
}

test("a seat in the config without permission: asked for once, approved, woken by the next message, the file untouched", { skip: process.platform !== "linux" }, async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "seatlink-unwoken-"));
  const dir = path.join(home, ".config/orca-seatlink");
  const tools = path.join(home, "tools");
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(tools);
  const keyFile = path.join(dir, "host-key.jwk");
  createHostKey(keyFile);
  const pot = await mupot(publicKeyX(keyFile));
  t.after(pot.close);
  const woke = path.join(home, "woke");
  fs.writeFileSync(path.join(tools, "orca"), `#!/bin/sh
case "$*" in
  *--help*) echo 'Usage: orca bot list [--json]' ;;
  "bot list"*) echo '{"ok":true,"result":{"bots":[{"id":"bot-alpha","name":"Alpha","agent":"claude","paused":false}]}}' ;;
  "orchestration send"*) echo woken >> '${woke}'; echo '{"ok":true,"result":{"message":{"id":"msg_0123456789ab"}}}' ;;
esac
`, { mode: 0o755 });
  const file = path.join(dir, "fleets.json");
  fs.writeFileSync(file, JSON.stringify({ config_version: 1, serve: "headless", serve_lock: true, mupot_tenant: "mumega", fleets: [{ name: "f", managed_by: MANAGED_BY, host: "example-host", host_agent_id: HOST_ID, host_key_file: keyFile, mode: "live", transport: "channel", auth_mode: "oauth-harness", seats: [seat("Alpha", 1)] }] }, null, 1));
  const before = fs.readFileSync(file);

  const env = { HOME: home, PATH: `${tools}:/usr/bin:/bin`, ORCA_SEATLINK_HOST: "example-host", NODE_OPTIONS: `--import ${path.join(import.meta.dirname, "fixtures/loopback.mjs")}`, TEST_HUB: pot.url, TEST_FAST: "100" };
  const service = { out: "", code: null, restarts: 0, child: null };
  const start = () => {
    service.child = spawn(process.execPath, [path.join(ROOT, "run-headless.mjs")], { env, cwd: home });
    service.child.stdout.on("data", (x) => (service.out += x));
    service.child.stderr.on("data", (x) => (service.out += x));
    // Exit 76 is the service asking to be started again.
    service.child.on("close", (code) => (code === 76 ? (service.restarts++, start()) : (service.code = code)));
  };
  start();
  t.after(() => { service.child.removeAllListeners("close"); service.child.kill("SIGKILL"); });

  assert.ok(await until(() => pot.asked.length > 0, 15_000), `nothing was asked for. The service said:\n${service.out}`);
  assert.deepEqual(pot.asked[0].map((b) => [b.name, b.agent_id, b.orca_bot_id]), [["Alpha", AGENT, "bot-alpha"]]);
  // Some more five-minute looks (3 s each here): the open request is not made again.
  await new Promise((r) => setTimeout(r, 7_000));
  assert.equal(pot.asked.length, 1, service.out);

  pot.approve();
  assert.ok(await until(() => service.restarts === 1 && (service.out.match(/started:/g) ?? []).length === 2, 15_000), `the service did not start again:\n${service.out}`);
  await new Promise((r) => setTimeout(r, 1_000));
  pot.sendMail();
  assert.ok(await until(() => fs.existsSync(woke), 10_000), `the bot was not woken. The service said:\n${service.out}`);
  assert.equal(pot.asked.length, 1, service.out);
  assert.equal(service.restarts, 1, service.out);
  assert.deepEqual(fs.readFileSync(file), before);
});

// ---- the running service's grant loop, against the fake computer ----

async function watch({ bots = [bot("Alpha"), bot("Beta")], seats, fleet = {}, refusals = { [aid(1)]: "not_granted" }, stopped = [], hours = 2, tick } = {}) {
  const w = world({ bots, granted: [grant("Beta", 2)], stopped, fleets: (w) => [w.managed(seats ?? [seat("Alpha", 1), seat("Beta", 2)], fleet)] });
  w.refusals = refusals;
  const res = await w.service({ hours, tick });
  return { w, res };
}
const askedFor = (w) => w.sent.map((bots) => bots.map((b) => [b.name, b.agent_id]));

test("not_granted: the seat's bot is asked for with the seat's agent, once while the request is open", async () => {
  const { w, res } = await watch();
  assert.deepEqual(askedFor(w), [[["Alpha", aid(1)]]]);
  assert.equal(res.restarts.length, 0);
});

test("not_granted: after 24 hours the request has run out and is made again", async () => {
  const { w } = await watch({ hours: 30 });
  assert.equal(w.sent.length, 2, JSON.stringify(w.asked));
});

test("not_granted: allowed on the bot's page with no request open, the service notices and starts again, once", async () => {
  // mupot refuses the request for good, so only the look at whoami can notice.
  const w = world({ bots: [bot("Alpha")], granted: [], fleets: (w) => [w.managed([seat("Alpha", 1)])], server: { doorOff: true } });
  w.refusals = { [aid(1)]: "not_granted" };
  const res = await w.service({ hours: 3, tick: (hour) => { if (hour >= 1 && !w.granted.length) w.granted.push(grant("Alpha", 1)); } });
  assert.equal(res.restarts.length, 1, JSON.stringify(res.restarts));
});

test("not_granted while mupot's list has the agent: not asked for, and no restart", async () => {
  const w = world({ bots: [bot("Alpha")], granted: [grant("Alpha", 1)], fleets: (w) => [w.managed([seat("Alpha", 1)])] });
  w.refusals = { [aid(1)]: "not_granted" };
  const res = await w.service({ hours: 3 });
  assert.deepEqual(w.sent, []);
  assert.equal(res.restarts.length, 0);
});

test("a seat of another identity's fleet is not asked for with this computer's key", async () => {
  const other = { name: "other", host_agent_id: "99999999-2222-4333-8444-555555555555", host_key_file: "/nonexistent/key", mode: "live", transport: "channel", auth_mode: "oauth-harness", seats: [seat("Alpha", 1)] };
  const w = world({ bots: [bot("Alpha")], granted: [grant("Beta", 2)], fleets: (w) => [w.managed([]), other] });
  w.refusals = { [aid(1)]: "not_granted" };
  await w.service({ hours: 2 });
  assert.deepEqual(w.sent, []);
});

test("a live seat of a fleet made by hand, same computer key: asked for", async () => {
  const w = world({ bots: [bot("Alpha"), bot("Beta")], granted: [grant("Beta", 2)], fleets: (w) => {
    const { managed_by: _, ...hand } = w.managed([seat("Alpha", 1)], { name: "mine" });
    return [w.managed([seat("Beta", 2)]), hand];
  } });
  w.refusals = { [aid(1)]: "not_granted" };
  await w.service({ hours: 2 });
  assert.deepEqual(askedFor(w), [[["Alpha", aid(1)]]]);
});

for (const [name, opts] of [
  ["grant_revoked", { refusals: { [aid(1)]: "grant_revoked" } }],
  ["ended while running", { refusals: { [aid(1)]: "revoked:grant_revoked" } }],
  ["held_by_other_host", { refusals: { [aid(1)]: "held_by_other_host" } }],
  ["a bot switched off in the config", { seats: [seat("Alpha", 1, { enabled: false }), seat("Beta", 2)] }],
  ["a paused bot", { bots: [bot("Alpha", { paused: true }), bot("Beta")] }],
  ["a bot the person stopped", { stopped: [{ agent_id: aid(1), stopped_at: "2026-01-01T00:00:00Z" }] }],
  ["a seat that only watches", { fleet: { mode: "watch" } }],
]) {
  test(`not asked for: ${name}`, async () => {
    const { w, res } = await watch(opts);
    assert.deepEqual(w.sent, [], JSON.stringify(w.asked));
    assert.equal(res.restarts.length, 0);
  });
}

// ---- `seatlink connect` ----

const twoBots = (refusal, extra = {}) => {
  const w = world({ bots: [bot("Alpha"), bot("Beta")], granted: [grant("Beta", 2)], fleets: (w) => [w.managed([seat("Alpha", 1), seat("Beta", 2)])], ...extra });
  w.refusals = { [aid(1)]: refusal };
  return w;
};

test("connect: not_granted asks with the seat's agent and keeps the one seat, before and after the approval", async () => {
  const w = twoBots("not_granted");
  const first = await w.connect();
  assert.equal(first.code, 0, first.text);
  assert.deepEqual(askedFor(w), [[["Alpha", aid(1)]]]);
  assert.deepEqual(w.woken().sort(), ["Alpha<-01", "Beta<-02"], first.text);
  w.granted.push(grant("Alpha", 1));
  w.refusals = {};
  const second = await w.connect();
  assert.equal(second.code, 0, second.text);
  assert.equal(w.sent.length, 1);
  assert.deepEqual(w.woken().sort(), ["Alpha<-01", "Beta<-02"]);
});

test("connect, then the running service: the same request, not a second link", async () => {
  const w = twoBots("not_granted");
  await w.connect();
  await w.service({ hours: 1 });
  assert.equal(new Set(w.asked.map((a) => a.url)).size, 1, JSON.stringify(w.asked));
});

test("connect: not_granted on a live seat of a fleet made by hand is asked for", async () => {
  const w = world({ bots: [bot("Alpha"), bot("Beta")], granted: [grant("Beta", 2)], fleets: (w) => {
    const { managed_by: _, ...hand } = w.managed([seat("Alpha", 1)], { name: "mine" });
    return [w.managed([seat("Beta", 2)]), hand];
  } });
  w.refusals = { [aid(1)]: "not_granted" };
  const r = await w.connect();
  assert.equal(r.code, 0, r.text);
  assert.deepEqual(askedFor(w), [[["Alpha", aid(1)]]]);
  assert.deepEqual(w.woken().sort(), ["Alpha<-01", "Beta<-02"], r.text);
});

for (const reason of ["held_by_other_host", "grant_revoked"]) {
  test(`connect: not asked for: ${reason}`, async () => {
    const w = twoBots(reason);
    const r = await w.connect();
    assert.equal(r.code, 0, r.text);
    assert.deepEqual(w.sent, [], JSON.stringify(w.asked));
  });
}

// ---- grant_reload: the service that adds seats while it runs ----

test("grant_reload: a seat refused while running is asked for with its agent, and subscribed again once allowed", async () => {
  const fileConfig = { fleets: [{ name: "f", managed_by: MANAGED_BY, host: "h", mode: "live", seats: [seat("Alpha", 1)] }] };
  const served = new Map([[aid(1), { name: "alpha", fleet: "f", spec: seat("Alpha", 1), transport: "refused:not_granted" }]]);
  const res = { state: "approved", bots: { ok: true, bots: [bot("Alpha")] }, granted: [], stopped: [] };
  const asked = [];
  const ac = new AbortController();
  let passes = 0;
  await watchGrantReload({
    fileConfig, host: "h", resolve: async () => res, service: { servedAgents: () => served, reloadSeats: async () => ({ added: [], removed: [], skipped: [] }) },
    log: () => {}, signal: ac.signal, askDoor: async (bots) => { asked.push(bots); return { ok: true, url: "https://pot.example/x", expiresAt: Date.now() + 3_600_000 }; },
    sleep: async () => { if (++passes > 3) ac.abort(); },
  });
  assert.deepEqual(asked, [[{ name: "Alpha", agent_id: aid(1), orca_bot_id: "bot-alpha" }]]);
  const plan = planReload({ current: new Map([[aid(1), served.get(aid(1))]]), desired: new Map([[aid(1), seat("Alpha", 1)]]) });
  assert.deepEqual([plan.remove, plan.add.length], [[aid(1)], 1]);
});
