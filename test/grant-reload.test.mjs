// grant_reload: a running service picks up a newly granted agent and drops a revoked one with no
// restart, maps agents to Orca bots only explicitly, never cuts an existing subscription, and never
// gives one agent two consumers. The service and the channel are the real ones; only mupot (a fake
// pot that enforces the server's one-socket-per-agent rule) and Orca are fakes.
import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createSeatlink } from "../lib/service.mjs";
import { loadHostKey, openFleetChannel } from "../lib/channel.mjs";
import { desiredSeats, planReload, reloadOnce, unwokenBots, watchGrantReload, grantReloadEnabled } from "../lib/grant-reload.mjs";
import { resolveGrantedSeats, describe as describeRes, stillWaiting } from "../lib/grant-watch.mjs";
import { whoamiByKey, parseGranted, publicXOf } from "../lib/host-identity.mjs";
import { whoamiServer } from "./fixtures/whoami-server.mjs";
import { approvalServer } from "./fixtures/approval-server.mjs";

const TENANT = "mumega";
const HOST_ID = "11111111-2222-4333-8444-555555555555";
const A1 = "aaaaaaaa-0000-4000-8000-000000000001";
const A2 = "aaaaaaaa-0000-4000-8000-000000000002";
const A3 = "aaaaaaaa-0000-4000-8000-000000000003";
const keys = crypto.generateKeyPairSync("ed25519");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "grant-reload-"));
const KEY_FILE = path.join(tmp, "host-key.jwk");
fs.writeFileSync(KEY_FILE, JSON.stringify(keys.privateKey.export({ format: "jwk" })), { mode: 0o600 });

const BOTS = [
  { id: "bot-juniper", name: "Juniper", agent: "claude", paused: false },
  { id: "bot-loom", name: "Loom", agent: "claude", paused: false },
  { id: "bot-scout", name: "Scout", agent: "codex", paused: false },
];
const listed = (bots = BOTS) => ({ ok: true, bots });
const grant = (agent_id, name, orca_bot_id) => ({ agent_id, slug: name.toLowerCase(), name, runtime: "", ...(orca_bot_id ? { orca_bot_id } : {}) });

// ── a fake pot: ticket route + seat-events socket, with mupot's claim rule ──────────────────────

const serverCanonical = ({ tenant, host_agent_id, agents, ts, nonce }) =>
  Buffer.from(["seat-events-ticket:v1", tenant, host_agent_id, [...new Set(agents)].sort().join(","), String(ts), nonce].join("\n"));

function fakePot({ grants = {}, silentSupersede = false } = {}) {
  const tickets = new Map(); // ticket -> agents
  const inbox = {}; // agent -> [seq], committed mail (D1)
  const holder = new Map(); // agent -> socket (mupot: one live socket per agent)
  const sockets = [];
  const events = { tickets: [], supersedes: [], overlaps: 0, backlogs: [] };
  let n = 0;
  const fetchImpl = async (url, init) => {
    assert.ok(String(url).endsWith("/api/fleet/events/ticket"), `unexpected request ${url}`);
    const body = JSON.parse(init.body);
    const valid = crypto.verify(null, serverCanonical({ tenant: TENANT, host_agent_id: body.host_agent_id, agents: body.agents, ts: body.ts, nonce: body.nonce }), keys.publicKey, Buffer.from(body.sig, "base64url"));
    if (!valid) return { status: 401, ok: false, headers: new Headers() };
    events.tickets.push([...body.agents].sort());
    const ok = body.agents.filter((a) => grants[a] === body.host_agent_id);
    if (!ok.length) return { status: 403, ok: false, headers: new Headers() };
    const ticket = `tk-${++n}`;
    tickets.set(ticket, ok);
    return { status: 200, ok: true, headers: new Headers({ "content-type": "application/json" }), json: async () => ({ ticket, agents: ok, refused: body.agents.filter((a) => !ok.includes(a)).map((agent) => ({ agent, reason: "not_granted" })) }) };
  };
  class WS {
    constructor(url) {
      this.url = url;
      this.listeners = {};
      this.closed = false;
      this.agents = new Set();
      sockets.push(this);
      queueMicrotask(() => !this.closed && this.emit("open"));
    }
    addEventListener(t, fn) {
      (this.listeners[t] ||= []).push(fn);
    }
    emit(t, data) {
      for (const fn of this.listeners[t] || []) fn({ data });
    }
    frame(o) {
      this.emit("message", JSON.stringify(o));
    }
    send(data) {
      if (data === "ping") return;
      const f = JSON.parse(data);
      if (f.type !== "hello") return;
      queueMicrotask(() => {
        const agents = tickets.get(f.ticket) ?? [];
        tickets.delete(f.ticket);
        const subs = [];
        for (const a of agents) {
          if (grants[a] !== HOST_ID) {
            subs.push({ agent: a, ok: false, reason: "not_granted" });
            continue;
          }
          const other = holder.get(a);
          if (other && other !== this && !other.closed) {
            // mupot claim(): the newer socket of the same host takes the agent.
            events.supersedes.push(a);
            other.agents.delete(a);
            // silentSupersede: the frame is lost (a half-dead socket); the old holder never hears it.
            if (!silentSupersede) other.frame({ type: "superseded", agent: a, reason: "newer_connection_same_host" });
          }
          holder.set(a, this);
          this.agents.add(a);
          subs.push({ agent: a, ok: true });
        }
        this.frame({ type: "ready", protocol: 1, host: HOST_ID, subscriptions: subs });
        // Catch-up from D1 above the hello's `since`, as the server does after ready.
        for (const sub of subs.filter((x) => x.ok)) {
          const since = Number(f.since?.[sub.agent] ?? 0);
          const rows = (inbox[sub.agent] ?? []).filter((q) => q > since);
          events.backlogs.push([sub.agent, since, rows]);
          this.frame({ type: "backlog", agent: sub.agent, unread: rows.length, complete: true, hints: rows.map((q) => ({ id: `${sub.agent}-m${q}`, seq: q, from_agent: "alpha", request_id: null })) });
        }
      });
    }
    close(code = 1000) {
      if (this.closed) return;
      this.closed = true;
      for (const a of this.agents) if (holder.get(a) === this) holder.delete(a);
      for (const fn of this.listeners.close || []) fn({ code });
    }
  }
  const pot = {
    events,
    sockets,
    WS,
    fetchImpl,
    grants,
    open: () => sockets.filter((s) => !s.closed),
    // A message committed for `agent`: stored, and hinted to the socket holding it (if any).
    post(agent) {
      const list = (inbox[agent] ??= []);
      const seq = (list.at(-1) ?? 0) + 1;
      list.push(seq);
      const s = holder.get(agent);
      if (s && !s.closed) s.frame({ type: "hint", agent, hint: { id: `${agent}-m${seq}`, seq, from_agent: "alpha", request_id: null } });
      return seq;
    },
    hint(agent, seq) {
      const s = holder.get(agent);
      if (s && !s.closed) s.frame({ type: "hint", agent, hint: { id: `m${seq}`, seq, from_agent: "alpha", request_id: null } });
      return Boolean(s && !s.closed);
    },
    revoke(agent) {
      delete grants[agent];
      const s = holder.get(agent);
      if (s && !s.closed) {
        s.agents.delete(agent);
        holder.delete(agent);
        s.frame({ type: "revoked", agent, reason: "grant_revoked" });
      }
    },
    // No agent may be held by two open sockets at once.
    check() {
      const seen = new Map();
      for (const s of pot.open()) for (const a of s.agents) {
        if (seen.has(a)) events.overlaps++;
        seen.set(a, s);
      }
      return events.overlaps;
    },
  };
  return pot;
}

const settle = async (rounds = 6) => {
  for (let i = 0; i < rounds; i++) await new Promise((r) => setImmediate(r));
};

function fixture({ seats = [], grants = {}, otherFleet = null, openChannel, maxChannelsPerHost, silentSupersede = false, cursors = new Map() } = {}) {
  const pot = fakePot({ grants, silentSupersede });
  const mails = [];
  const logs = [];
  const fleet = { name: "seatlink-h", managed_by: "seatlink init", host: "h", host_agent_id: HOST_ID, host_key_file: KEY_FILE, mode: "live", seats };
  const fileConfig = { mupot_tenant: TENANT, mupot_api_url: "https://pot.example", grant_reload: true, fleets: [fleet, ...(otherFleet ? [otherFleet] : [])] };
  // The persisted cursor (state.json in a real run): what a seat resumes from, and what `since` sends.
  const state = { receipt() {}, setCursor: (a, q) => cursors.set(a, Math.max(cursors.get(a) ?? 0, q)), getCursor: (a) => cursors.get(a) ?? 0 };
  const orca = { sendMail: async (m) => (mails.push(m), { accepted: true, verified: true, messageId: `msg-${mails.length}` }) };
  const svc = createSeatlink({
    config: fileConfig, orca, log: (l) => logs.push(l), host: "h", state, registry: {}, herdrRunning: () => false,
    fetchImpl: pot.fetchImpl, WebSocketImpl: pot.WS, alerter: { alert() {}, clear() {} }, flightReporter: null,
    ...(openChannel ? { openChannel } : {}), ...(maxChannelsPerHost ? { maxChannelsPerHost } : {}),
  });
  const approved = (granted, extra = {}) => ({ state: "approved", hostAgentId: HOST_ID, granted, stopped: null, bots: listed(), ...extra });
  const reload = (res) => reloadOnce({ res, fileConfig, host: "h", service: svc, log: (l) => logs.push(l) });
  return { pot, svc, mails, logs, fileConfig, fleet, approved, reload, cursors };
}

const seatOf = (agent, bot) => ({ seat: bot.name.toLowerCase(), mupot_agent_id: agent, delivery_kind: "bot", bot_id: bot.id, bot_name: bot.name, bot_mail_type: "handoff", inbox_mode: "attached", enabled: true });

// ── the flag ─────────────────────────────────────────────────────────────────────────────────

test("grant_reload is off unless the config says true", () => {
  assert.equal(grantReloadEnabled({}), false);
  assert.equal(grantReloadEnabled({ grant_reload: "true" }), false);
  assert.equal(grantReloadEnabled({ grant_reload: true }), true);
});

// ── explicit mapping ─────────────────────────────────────────────────────────────────────────

test("mapping: an agent maps to the Orca bot mupot names by id (orca_bot_id), never to a bot by name", () => {
  const fileConfig = { fleets: [{ managed_by: "seatlink init", host: "h", seats: [] }] };
  const d = desiredSeats({
    fileConfig, host: "h", bots: listed(),
    granted: [
      grant(A1, "Scout", "bot-juniper"), // the id wins over a bot named like the agent
      grant(A2, "Loom"), // a bot named Loom exists, but no explicit mapping: not served
      { ...grant(A3, "Nova"), runtime: "claude-code (Orca bot Scout)" }, // a runtime label is not an address either
    ],
  });
  assert.deepEqual([...d.desired.keys()], [A1]);
  assert.equal(d.desired.get(A1).bot_id, "bot-juniper");
  assert.deepEqual(d.unmapped.map((a) => a.agent_id), [A2, A3]);
});

test("mapping: a seat the owner wrote in the file is explicit, and wins over mupot's bot", () => {
  const fileConfig = { fleets: [{ managed_by: "seatlink init", host: "h", seats: [seatOf(A1, BOTS[1])] }] };
  const d = desiredSeats({ fileConfig, host: "h", bots: listed(), granted: [grant(A1, "Loom", "bot-scout")] });
  assert.equal(d.desired.get(A1).bot_id, "bot-loom");
});

test("mapping: a seat turned off in the file is never served; a bot of another fleet is never reused", () => {
  const fileConfig = { fleets: [{ managed_by: "seatlink init", host: "h", seats: [{ ...seatOf(A1, BOTS[0]), enabled: false }] }] };
  const d = desiredSeats({ fileConfig, host: "h", bots: listed(), granted: [grant(A1, "Juniper", "bot-juniper"), grant(A2, "Loom", "bot-loom")], otherBots: new Set(["bot-loom"]) });
  assert.deepEqual([...d.desired.keys()], []);
  assert.deepEqual(d.conflicts.map((c) => [c.agent.agent_id, c.why]), [[A2, "bot_in_use"]]);
});

test("mapping: two grants naming one bot: the agent already woken keeps it, the other is not served", () => {
  const fileConfig = { fleets: [{ managed_by: "seatlink init", host: "h", seats: [] }] };
  const current = new Map([[A2, seatOf(A2, BOTS[0])]]);
  const d = desiredSeats({ fileConfig, host: "h", bots: listed(), current, granted: [grant(A1, "Alpha", "bot-juniper"), grant(A2, "Beta", "bot-juniper")] });
  assert.deepEqual([...d.desired.keys()], [A2]);
  assert.deepEqual(d.conflicts.map((c) => c.agent.agent_id), [A1]);
});

test("mapping: an older pot (no grant list) changes nothing; an unreadable Orca keeps what runs and adds nothing", () => {
  const fileConfig = { fleets: [{ managed_by: "seatlink init", host: "h", seats: [] }] };
  const current = new Map([[A1, seatOf(A1, BOTS[0])]]);
  const old = desiredSeats({ fileConfig, host: "h", bots: listed(), current, granted: null });
  assert.equal(old.known, false);
  const blind = desiredSeats({ fileConfig, host: "h", bots: { ok: false }, current, granted: [grant(A1, "Juniper", "bot-juniper"), grant(A2, "Loom", "bot-loom")] });
  assert.deepEqual([...blind.desired.keys()], [A1]);
});

test("mapping: an agent listed both granted and stopped is not served (fail closed)", () => {
  const fileConfig = { fleets: [{ managed_by: "seatlink init", host: "h", seats: [] }] };
  const d = desiredSeats({ fileConfig, host: "h", bots: listed(), granted: [grant(A1, "Juniper", "bot-juniper")], stopped: [{ agent_id: A1 }] });
  assert.deepEqual([...d.desired.keys()], []);
});

test("whoami: orca_bot_id and stopped are read when mupot sends them; today's answer parses exactly as before", async () => {
  assert.deepEqual(parseGranted([{ agent_id: A1, slug: "j", name: "J", runtime: "", orca_bot_id: "bot-juniper" }])[0].orca_bot_id, "bot-juniper");
  assert.equal("orca_bot_id" in parseGranted([{ agent_id: A1, slug: "j", name: "J", runtime: "", orca_bot_id: "../../etc" }])[0], false, "a malformed id is dropped");
  assert.equal("orca_bot_id" in parseGranted([{ agent_id: A1, slug: "j", name: "J", runtime: "" }])[0], false);
  const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  const key = keys.privateKey;
  const today = await whoamiByKey({ api: "https://x", tenant: TENANT, key, fetchImpl: async () => json({ ok: true, agent_id: HOST_ID, tenant: TENANT, granted: [] }) });
  assert.deepEqual(today, { ok: true, hostAgentId: HOST_ID, granted: [] });
  const next = await whoamiByKey({ api: "https://x", tenant: TENANT, key, fetchImpl: async () => json({ ok: true, agent_id: HOST_ID, tenant: TENANT, granted: [], stopped: [{ agent_id: A2, stopped_at: "2026-12-19T10:00:00Z" }] }) });
  assert.deepEqual(next.stopped, [{ agent_id: A2, stopped_at: "2026-12-19T10:00:00Z" }]);
});

test("start with grant_reload: the init fleet serves only explicitly mapped granted agents (resolveGrantedSeats explicit)", async () => {
  const srv = whoamiServer({ registered: { [publicXOf(keys.privateKey)]: HOST_ID }, grants: { [HOST_ID]: [grant(A1, "Juniper", "bot-juniper"), grant(A2, "Loom")] } });
  const config = { mupot_tenant: TENANT, mupot_api_url: "https://pot.example", grant_reload: true, fleets: [{ name: "f", managed_by: "seatlink init", host: "h", host_key_file: KEY_FILE, seats: [] }] };
  const res = await resolveGrantedSeats({ config, host: "h", fetchImpl: srv.fetchImpl, listBots: async () => listed(), explicit: true });
  assert.equal(res.state, "approved");
  assert.deepEqual(res.config.fleets[0].seats.map((s) => [s.mupot_agent_id, s.bot_id]), [[A1, "bot-juniper"]]);
  assert.deepEqual(res.unmapped.map((a) => a.agent_id), [A2], "Loom is a bot here, but a name is not a mapping");
  assert.equal(config.fleets[0].seats.length, 0, "the config file object is never changed");
});

test("an older pot that sends no grant list: start keeps the init fleet's seats, and the first reload takes none away", async () => {
  const fx = fixture({ seats: [seatOf(A1, BOTS[0])], grants: { [A1]: HOST_ID } });
  // A pot from before `granted`: a signed, valid whoami answer with no grant list in it.
  const srv = whoamiServer({ registered: { [publicXOf(keys.privateKey)]: HOST_ID } });
  const fetchImpl = async (url, init) => {
    const r = await srv.fetchImpl(url, init);
    const body = await r.json();
    delete body.granted;
    return new Response(JSON.stringify(body), { status: r.status, headers: { "content-type": "application/json" } });
  };
  const res = await resolveGrantedSeats({ config: fx.fileConfig, host: "h", fetchImpl, listBots: async () => listed(), explicit: true });
  assert.equal(srv.calls.length, 1);
  assert.equal(res.state, "approved");
  assert.equal(res.granted, null, "no answer is never \"nothing granted\"");
  assert.deepEqual(res.config.fleets[0].seats, [seatOf(A1, BOTS[0])], "start serves the seats as written");
  let line;
  assert.doesNotThrow(() => (line = describeRes(res)));
  assert.ok(!String(line).includes("Waiting for your admin"), "an older pot is not reported as no bot approved yet");
  assert.equal(stillWaiting(res), false);

  await fx.svc.start();
  await settle();
  const out = await fx.reload(res);
  await settle();
  assert.deepEqual(out.removed, []);
  assert.deepEqual(out.added, []);
  assert.deepEqual([...fx.svc.servedAgents().keys()], [A1], "the seat is intact");
  assert.equal(fx.svc.seats.get("juniper").transport, "open");
  assert.ok(fx.pot.hint(A1, 1));
  await settle();
  assert.deepEqual(fx.mails.map((m) => m.to), ["bot:bot-juniper"], "and it still wakes its bot");
  await fx.svc.stop();
});

test("bot_not_on_computer: mupot moves a served agent to a bot this computer lacks; the old bot is dropped and free for another grantee", async () => {
  const fileConfig = { fleets: [{ managed_by: "seatlink init", host: "h", seats: [] }] };
  const d = desiredSeats({ fileConfig, host: "h", bots: listed(), current: new Map([[A1, seatOf(A1, BOTS[0])]]), granted: [grant(A1, "Juniper", "bot-missing"), grant(A2, "Loom", "bot-juniper")] });
  assert.deepEqual([...d.desired].map(([a, s]) => [a, s.bot_id]), [[A2, "bot-juniper"]]);
  assert.deepEqual(d.conflicts.map((c) => [c.agent.agent_id, c.why]), [[A1, "bot_not_on_computer"]]);

  const fx = fixture({ seats: [], grants: { [A1]: HOST_ID, [A2]: HOST_ID } });
  await fx.svc.start();
  await fx.reload(fx.approved([grant(A1, "Juniper", "bot-juniper")]));
  await settle();
  assert.deepEqual([...fx.svc.servedAgents()].map(([a, s]) => [a, s.spec.bot_id]), [[A1, "bot-juniper"]]);
  const r = await fx.reload(fx.approved([grant(A1, "Juniper", "bot-missing"), grant(A2, "Loom", "bot-juniper")]));
  await settle();
  assert.deepEqual(r.removed, ["juniper"], "the old bot is not woken for A1 any more");
  assert.equal(r.added.length, 1);
  assert.deepEqual([...fx.svc.servedAgents()].map(([a, s]) => [a, s.spec.bot_id]), [[A2, "bot-juniper"]], "the freed bot now wakes the other grantee");
  assert.ok(fx.logs.some((l) => l.includes("mupot names an Orca bot this computer does not have")));
  assert.equal(fx.pot.hint(A1, 1), false, "A1 has no subscription left");
  assert.ok(fx.pot.hint(A2, 1));
  await settle();
  assert.deepEqual(fx.mails.map((m) => m.to), ["bot:bot-juniper"], "one wake, for A2");
  assert.equal(fx.pot.check(), 0);
  await fx.svc.stop();
});

// ── the running service ──────────────────────────────────────────────────────────────────────

test("add: a newly granted agent is served at once, on a new socket; the existing socket and its agent are untouched", async () => {
  const fx = fixture({ seats: [seatOf(A1, BOTS[0])], grants: { [A1]: HOST_ID } });
  await fx.svc.start();
  await settle();
  const first = fx.pot.open();
  assert.equal(first.length, 1);
  assert.ok(fx.pot.hint(A1, 1));
  await settle();
  assert.equal(fx.mails.length, 1);

  fx.pot.grants[A2] = HOST_ID; // a person approves Loom on mupot
  const r = await fx.reload(fx.approved([grant(A1, "Juniper", "bot-juniper"), grant(A2, "Loom", "bot-loom")]));
  await settle();
  assert.deepEqual(r.added, ["loom"]);
  assert.deepEqual(fx.pot.events.tickets.at(-1), [A2], "the new ticket asks only for the new agent");
  assert.equal(first[0].closed, false, "the existing socket was not cut");
  assert.deepEqual([...first[0].agents], [A1], "the existing subscription is as it was");
  assert.equal(fx.pot.open().length, 2);
  assert.ok(fx.pot.hint(A2, 1));
  assert.ok(fx.pot.hint(A1, 2));
  await settle();
  assert.deepEqual(fx.mails.map((m) => m.to), ["bot:bot-juniper", "bot:bot-loom"], "Loom's mail wakes the Loom bot");
  assert.deepEqual(fx.pot.events.supersedes, [], "no agent was moved between sockets");
  assert.equal(fx.pot.check(), 0);
  await fx.svc.stop();
});

test("revoke: a revoked agent's seat is taken away; the other agent keeps its socket and its wakes", async () => {
  const fx = fixture({ seats: [seatOf(A1, BOTS[0]), seatOf(A2, BOTS[1])], grants: { [A1]: HOST_ID, [A2]: HOST_ID } });
  await fx.svc.start();
  await settle();
  const sock = fx.pot.open()[0];
  fx.pot.revoke(A2);
  await settle();
  const r = await fx.reload(fx.approved([grant(A1, "Juniper", "bot-juniper")], { stopped: [{ agent_id: A2 }] }));
  assert.deepEqual(r.removed, ["loom"]);
  assert.deepEqual([...fx.svc.seats.keys()], ["juniper"]);
  assert.ok(fx.logs.some((l) => l.includes("stopped waking loom (stopped by a person on mupot)")));
  assert.equal(sock.closed, false, "the socket stays open for Juniper");
  assert.ok(fx.pot.hint(A1, 5));
  await settle();
  assert.deepEqual(fx.mails.map((m) => m.to), ["bot:bot-juniper"]);
  await fx.svc.stop();
});

test("revoke, then granted again: the agent gets a fresh subscription and is woken again", async () => {
  const fx = fixture({ seats: [seatOf(A1, BOTS[0]), seatOf(A2, BOTS[1])], grants: { [A1]: HOST_ID, [A2]: HOST_ID } });
  await fx.svc.start();
  await settle();
  fx.pot.revoke(A2);
  await settle();
  assert.match(fx.svc.seats.get("loom").transport, /^refused:revoked/);
  fx.pot.grants[A2] = HOST_ID; // "Wake it again" on mupot, before seatlink looked
  const r = await fx.reload(fx.approved([grant(A1, "Juniper", "bot-juniper"), grant(A2, "Loom", "bot-loom")]));
  await settle();
  assert.deepEqual([r.removed, r.added], [["loom"], ["loom"]]);
  assert.equal(fx.svc.seats.get("loom").transport, "open");
  assert.ok(fx.pot.hint(A2, 9));
  await settle();
  assert.deepEqual(fx.mails.map((m) => m.to), ["bot:bot-loom"]);
  assert.equal(fx.pot.check(), 0);
  await fx.svc.stop();
});

test("unchanged: the same grants change nothing: no ticket, no socket, no seat", async () => {
  const fx = fixture({ seats: [seatOf(A1, BOTS[0])], grants: { [A1]: HOST_ID } });
  await fx.svc.start();
  await settle();
  const before = { tickets: fx.pot.events.tickets.length, sockets: fx.pot.sockets.length, seat: fx.svc.seats.get("juniper") };
  for (let i = 0; i < 3; i++) {
    const r = await fx.reload(fx.approved([grant(A1, "Juniper", "bot-juniper")]));
    assert.deepEqual([r.changed, r.added, r.removed], [false, [], []]);
  }
  assert.equal(fx.pot.events.tickets.length, before.tickets);
  assert.equal(fx.pot.sockets.length, before.sockets);
  assert.equal(fx.svc.seats.get("juniper"), before.seat, "the very same seat object");
  await fx.svc.stop();
});

test("crash mid-reload: nothing half-added, existing seats untouched, and the next reload finishes the job", async () => {
  let failNext = false;
  const openChannel = (args) => {
    if (failNext) {
      failNext = false;
      throw new Error("injected: socket layer crashed");
    }
    return openFleetChannel(args);
  };
  const fx = fixture({ seats: [seatOf(A1, BOTS[0])], grants: { [A1]: HOST_ID, [A2]: HOST_ID, [A3]: HOST_ID }, openChannel });
  await fx.svc.start();
  await settle();
  const sock = fx.pot.open()[0];
  const want = fx.approved([grant(A1, "Juniper", "bot-juniper"), grant(A2, "Loom", "bot-loom"), grant(A3, "Scout", "bot-scout")]);
  failNext = true;
  await assert.rejects(fx.reload(want), /injected/);
  assert.deepEqual([...fx.svc.seats.keys()], ["juniper"], "no new seat is left half registered");
  assert.deepEqual([...fx.svc.servedAgents().keys()], [A1]);
  assert.equal(sock.closed, false);
  assert.ok(fx.pot.hint(A1, 1));
  await settle();
  assert.equal(fx.mails.length, 1, "the existing agent is still woken");
  // The loop survives a failed pass and the next pass works the plan out again.
  const r = await fx.reload(want);
  await settle();
  assert.deepEqual(r.added.sort(), ["loom", "scout"]);
  assert.equal(fx.pot.check(), 0);
  assert.deepEqual(fx.pot.events.supersedes, []);
  await fx.svc.stop();
});

test("crash mid-reload in the loop: a failed whoami or reload is logged, and the next pass applies", async () => {
  const fx = fixture({ seats: [], grants: { [A1]: HOST_ID } });
  await fx.svc.start();
  const ac = new AbortController();
  let pass = 0;
  const resolve = async () => {
    pass++;
    if (pass === 1) throw new Error("whoami crashed");
    if (pass === 3) ac.abort();
    return fx.approved([grant(A1, "Juniper", "bot-juniper")]);
  };
  await watchGrantReload({ fileConfig: fx.fileConfig, host: "h", resolve, service: fx.svc, log: (l) => fx.logs.push(l), signal: ac.signal, sleep: async () => {} });
  assert.ok(fx.logs.some((l) => l.startsWith("grant reload: pass failed")));
  assert.deepEqual([...fx.svc.seats.keys()], ["juniper"]);
  await fx.svc.stop();
});

test("duplicates: two reloads at once serve the agent once, on one socket", async () => {
  const fx = fixture({ seats: [], grants: { [A1]: HOST_ID } });
  await fx.svc.start();
  const want = fx.approved([grant(A1, "Juniper", "bot-juniper")]);
  const [a, b] = await Promise.all([fx.reload(want), fx.reload(want)]);
  await settle();
  assert.deepEqual([...a.added, ...b.added], ["juniper"]);
  assert.equal(fx.pot.events.tickets.filter((t) => t.includes(A1)).length, 1);
  assert.equal(fx.svc.servedAgents().size, 1);
  assert.equal(fx.pot.check(), 0);
  await fx.svc.stop();
});

test("duplicates: an agent a hand-made fleet already serves is never added again; nor is its bot", async () => {
  const other = { name: "hand", host: "h", host_agent_id: HOST_ID, host_key_file: KEY_FILE, mode: "live", seats: [seatOf(A1, BOTS[0])] };
  const fx = fixture({ seats: [], grants: { [A1]: HOST_ID, [A2]: HOST_ID }, otherFleet: other });
  await fx.svc.start();
  await settle();
  const r = await fx.reload(fx.approved([grant(A1, "Juniper", "bot-loom"), grant(A2, "Loom", "bot-juniper")]));
  await settle();
  assert.deepEqual(r.added, [], "A1 is served by the hand fleet; A2 names the hand fleet's bot");
  assert.equal(fx.svc.servedAgents().size, 1);
  assert.ok(fx.logs.some((l) => l.includes('"Loom" is not woken (its Orca bot already wakes another agent)')));
  // service.reloadSeats refuses a duplicate even when asked directly.
  const direct = await fx.svc.reloadSeats({ fleet: fx.fleet, hostAgentId: HOST_ID, add: [seatOf(A1, BOTS[2])] });
  assert.deepEqual(direct.skipped, [{ seat: "scout", why: "already_served" }]);
  assert.equal(fx.pot.check(), 0);
  await fx.svc.stop();
});

test("a reload never takes away a seat of another fleet", async () => {
  const other = { name: "hand", host: "h", host_agent_id: HOST_ID, host_key_file: KEY_FILE, mode: "live", seats: [seatOf(A1, BOTS[0])] };
  const fx = fixture({ seats: [], grants: { [A1]: HOST_ID }, otherFleet: other });
  await fx.svc.start();
  await settle();
  const r = await fx.reload(fx.approved([]));
  assert.deepEqual(r.removed, []);
  assert.deepEqual([...fx.svc.seats.keys()], ["juniper"]);
  await fx.svc.stop();
});

test("past mupot's socket cap the service asks for one restart instead of adding", async () => {
  const fx = fixture({ seats: [seatOf(A1, BOTS[0])], grants: { [A1]: HOST_ID, [A2]: HOST_ID }, maxChannelsPerHost: 1 });
  await fx.svc.start();
  await settle();
  const r = await fx.reload(fx.approved([grant(A1, "Juniper", "bot-juniper"), grant(A2, "Loom", "bot-loom")]));
  assert.deepEqual([r.restart, r.added], [true, []]);
  assert.equal(fx.svc.servedAgents().size, 1);
  await fx.svc.stop();
});

test("the loop keeps asking for local bots that are not granted yet, once per change of that set", async () => {
  const fx = fixture({ seats: [seatOf(A1, BOTS[0])], grants: { [A1]: HOST_ID } });
  await fx.svc.start();
  await settle();
  const asked = [];
  const ac = new AbortController();
  let pass = 0;
  let bots = listed(BOTS.slice(0, 2));
  const resolve = async () => {
    pass++;
    if (pass === 3) bots = listed(BOTS); // Scout is added in Orca
    if (pass === 5) ac.abort();
    return fx.approved([grant(A1, "Juniper", "bot-juniper")], { bots });
  };
  const askDoor = async (specs) => (asked.push(specs), { ok: false, reason: "already_enrolled", retry: false, status: 409 });
  await watchGrantReload({ fileConfig: fx.fileConfig, host: "h", resolve, service: fx.svc, askDoor, log: (l) => fx.logs.push(l), signal: ac.signal, sleep: async () => {} });
  assert.deepEqual(
    asked,
    [
      [{ name: "Loom", orca_bot_id: "bot-loom" }],
      [{ name: "Loom", orca_bot_id: "bot-loom" }, { name: "Scout", orca_bot_id: "bot-scout" }],
    ],
    "asked again only when the set changed, carrying v2 orca_bot_id, and never for a woken bot",
  );
  assert.ok(fx.logs.some((l) => l.includes("not woken yet: Loom") && l.includes("already_enrolled")));
  await fx.svc.stop();
});

test("unwokenBots leaves out served, granted, stopped and turned-off bots", () => {
  const fileConfig = { fleets: [{ managed_by: "seatlink init", host: "h", seats: [{ bot_id: "bot-scout", enabled: false }] }] };
  const served = new Map([[A1, { spec: { bot_id: "bot-juniper" } }]]);
  const out = unwokenBots({ fileConfig, host: "h", bots: listed([...BOTS, { id: "bot-x", name: "X" }, { id: "bot-y", name: "Y" }]), served, granted: [grant(A2, "Loom", "bot-loom")], stopped: [{ agent_id: A3, orca_bot_id: "bot-x" }] });
  assert.deepEqual(out.map((b) => b.id), ["bot-y"]);
  assert.equal(unwokenBots({ fileConfig, host: "h", bots: { ok: false }, served, granted: [], stopped: [] }), null);
});

test("planReload: a changed bot is replaced; a refused subscription is renewed at most once per window", () => {
  const current = new Map([
    [A1, { spec: seatOf(A1, BOTS[0]), transport: "open" }],
    [A2, { spec: seatOf(A2, BOTS[1]), transport: "refused:revoked:grant_revoked" }],
    [A3, { spec: seatOf(A3, BOTS[2]), transport: "refused:superseded:newer_connection_same_host" }],
  ]);
  const desired = new Map([[A1, seatOf(A1, BOTS[2])], [A2, seatOf(A2, BOTS[1])], [A3, seatOf(A3, BOTS[2])]]);
  const p = planReload({ current, desired });
  assert.deepEqual(p.remove, [A1, A2], "superseded means another consumer took it: never fought over");
  assert.deepEqual(p.add.map((s) => s.mupot_agent_id), [A1, A2]);
  const held = planReload({ current, desired, mayResubscribe: () => false });
  assert.deepEqual(held.remove, [A1]);
});

test("a changed bot moves the agent to a new socket once; the old socket never takes it back, even after it reconnects", async () => {
  // Reconnects at once in this test (the real channel waits 1s, doubling).
  const openChannel = (args) => openFleetChannel({ ...args, sleep: async () => {} });
  const fx = fixture({ seats: [], grants: { [A1]: HOST_ID, [A2]: HOST_ID }, openChannel });
  await fx.svc.start();
  await fx.reload(fx.approved([grant(A1, "Juniper", "bot-juniper"), grant(A2, "Loom", "bot-loom")]));
  await settle();
  const old = fx.pot.open()[0];
  assert.deepEqual([...old.agents].sort(), [A1, A2]);
  const r = await fx.reload(fx.approved([grant(A1, "Juniper", "bot-scout"), grant(A2, "Loom", "bot-loom")]));
  await settle();
  assert.deepEqual([r.removed, r.added], [["juniper"], ["scout"]]);
  assert.equal(fx.svc.seats.get("scout").transport, "open", "the old socket's 'superseded' does not touch the new seat");
  // mupot restarts the old socket: the channel asks again only for the agents it still serves.
  old.close(1011);
  await settle(12);
  assert.deepEqual(fx.pot.events.tickets.at(-1), [A2]);
  assert.equal(fx.pot.check(), 0);
  assert.equal(fx.svc.seats.get("scout").transport, "open");
  assert.ok(fx.pot.hint(A1, 3));
  await settle();
  assert.deepEqual(fx.mails.map((m) => m.to), ["bot:bot-scout"], "Juniper's agent now wakes the Scout bot, once");
  await fx.svc.stop();
});

test("a lost 'superseded' frame: the old socket still never asks for the moved agent again", async () => {
  const openChannel = (args) => openFleetChannel({ ...args, sleep: async () => {} });
  const fx = fixture({ seats: [], grants: { [A1]: HOST_ID, [A2]: HOST_ID }, openChannel, silentSupersede: true });
  await fx.svc.start();
  await fx.reload(fx.approved([grant(A1, "Juniper", "bot-juniper"), grant(A2, "Loom", "bot-loom")]));
  await settle();
  const old = fx.pot.open()[0];
  await fx.reload(fx.approved([grant(A1, "Juniper", "bot-scout"), grant(A2, "Loom", "bot-loom")]));
  await settle();
  old.close(1011);
  await settle(12);
  assert.deepEqual(fx.pot.events.tickets.at(-1), [A2], "the moved agent was dropped from the old channel, not just refused");
  assert.equal(fx.pot.events.supersedes.filter((a) => a === A1).length, 1, "moved once, never taken back");
  assert.equal(fx.svc.seats.get("scout").transport, "open");
  await fx.svc.stop();
});

// ── acceptance (item 728, Viamar): live mail after the backlog still wakes an idle agent ────────

const quick = (spec) => ({ ...spec, mail_debounce_ms: 0 });

test("item 728, at start: after the backlog is caught up, a brand-new message while idle still wakes the bot", async () => {
  const fx = fixture({ seats: [quick(seatOf(A1, BOTS[0]))], grants: { [A1]: HOST_ID } });
  fx.pot.post(A1);
  fx.pot.post(A1);
  fx.pot.post(A1); // three unread before the service starts
  await fx.svc.start();
  await settle();
  assert.deepEqual(fx.pot.events.backlogs, [[A1, 0, [1, 2, 3]]]);
  assert.equal(fx.mails.length, 1, "one wake for the backlog");
  assert.equal(fx.cursors.get(A1), 3, "the cursor kept after the backlog is its last seq");
  // Idle now. A new message arrives later.
  const seq = fx.pot.post(A1);
  await settle();
  assert.equal(seq, 4);
  assert.equal(fx.mails.length, 2, "the newer hint is not filtered out by the cursor kept after the backlog");
  assert.match(fx.mails[1].subject + fx.mails[1].body, /4/);
  assert.equal(fx.cursors.get(A1), 4);
  await fx.svc.stop();
});

test("item 728, inside the wake window: a message right after the backlog wake is held, then still wakes the bot", async () => {
  const fx = fixture({ seats: [{ ...seatOf(A1, BOTS[0]), mail_debounce_ms: 40 }], grants: { [A1]: HOST_ID } });
  fx.pot.post(A1);
  await fx.svc.start();
  await settle();
  assert.equal(fx.mails.length, 1);
  fx.pot.post(A1); // lands inside the 40 ms window
  await settle();
  assert.equal(fx.mails.length, 1, "held for the window, not dropped");
  await new Promise((r) => setTimeout(r, 80));
  await settle();
  assert.equal(fx.mails.length, 2, "woken when the window ends");
  assert.equal(fx.cursors.get(A1), 2);
  await fx.svc.stop();
});

test("item 728, after a hot reload: an added agent's backlog wakes it, and a later message wakes it again", async () => {
  const fx = fixture({ seats: [quick(seatOf(A1, BOTS[0]))], grants: { [A1]: HOST_ID } });
  await fx.svc.start();
  await settle();
  fx.pot.grants[A2] = HOST_ID;
  fx.pot.post(A2);
  fx.pot.post(A2); // Loom's mail waiting before it was granted to this computer
  const fileConfigQuick = fx.fileConfig;
  await reloadOnce({ res: fx.approved([grant(A1, "Juniper", "bot-juniper"), grant(A2, "Loom", "bot-loom")]), fileConfig: fileConfigQuick, host: "h", service: fx.svc, log: () => {} });
  await settle();
  assert.deepEqual(fx.pot.events.backlogs.at(-1), [A2, 0, [1, 2]]);
  assert.deepEqual(fx.mails.map((m) => m.to), ["bot:bot-loom"]);
  assert.equal(fx.cursors.get(A2), 2);
  // The reload seat uses the default 60 s window; let the window pass by moving the seat's clock.
  const seat = fx.svc.seats.get("loom");
  seat.lastNoticeAt -= 61_000;
  fx.pot.post(A2);
  await settle();
  assert.deepEqual(fx.mails.map((m) => m.to), ["bot:bot-loom", "bot:bot-loom"], "a new message after the backlog still wakes Loom");
  assert.equal(fx.cursors.get(A2), 3);
  await fx.svc.stop();
});

test("item 728, after a reload re-subscribes an agent: the kept cursor replays nothing old and lets every newer message through", async () => {
  const fx = fixture({ seats: [quick(seatOf(A1, BOTS[0]))], grants: { [A1]: HOST_ID } });
  fx.pot.post(A1);
  fx.pot.post(A1);
  await fx.svc.start();
  await settle();
  assert.equal(fx.cursors.get(A1), 2);
  fx.pot.revoke(A1);
  await settle();
  fx.pot.grants[A1] = HOST_ID; // granted again
  fx.pot.post(A1); // seq 3 lands while the agent had no subscription
  await fx.reload(fx.approved([grant(A1, "Juniper", "bot-juniper")]));
  await settle();
  assert.deepEqual(fx.pot.events.backlogs.at(-1), [A1, 2, [3]], "the new subscription asks from the kept cursor");
  assert.equal(fx.mails.length, 2, "seq 3, missed while revoked, wakes the bot once");
  const seat = fx.svc.seats.get("juniper");
  seat.lastNoticeAt -= 61_000;
  fx.pot.post(A1);
  await settle();
  assert.equal(fx.mails.length, 3, "and a later live message wakes it again");
  assert.equal(fx.cursors.get(A1), 4);
  await fx.svc.stop();
});

test("a seat being replaced finishes its send before its replacement exists (never two consumers, not even briefly)", async () => {
  const fx = fixture({ seats: [], grants: { [A1]: HOST_ID } });
  await fx.svc.start();
  await fx.reload(fx.approved([grant(A1, "Juniper", "bot-juniper")]));
  await settle();
  const old = fx.svc.seats.get("juniper");
  let release;
  old.chain = new Promise((r) => (release = r)); // a send to the old bot is still out
  const p = fx.reload(fx.approved([grant(A1, "Juniper", "bot-scout")]));
  await settle();
  assert.equal(fx.svc.seats.has("scout"), false, "no replacement while the old send is out");
  assert.equal(fx.svc.servedAgents().size, 0);
  release();
  const r = await p;
  assert.deepEqual(r.added, ["scout"]);
  await fx.svc.stop();
});

test("stopping while a ticket is out opens no socket afterwards (no leaked socket or keepalive timer)", async () => {
  let releaseTicket;
  const pot = fakePot({ grants: { [A1]: HOST_ID } });
  const gate = new Promise((r) => (releaseTicket = r));
  const ac = new AbortController();
  const done = openFleetChannel({
    api: "https://pot.example", identity: { tenant: TENANT, hostAgentId: HOST_ID, key: keys.privateKey },
    seats: [{ agent: A1, spec: { seat: "j" }, since: () => 0 }], onHints() {}, onState() {}, log() {}, signal: ac.signal,
    fetchImpl: async (...a) => (await gate, pot.fetchImpl(...a)), WebSocketImpl: pot.WS, keepaliveMs: 60_000,
  });
  ac.abort();
  releaseTicket();
  await done;
  assert.equal(pot.sockets.length, 0);
});

// ── Loom round 1 (P1-1, P1-2) ───────────────────────────────────────────────────────────────

test("P1-1: a stale channel's late refusal, retry or hint after its seat was replaced never reaches the live replacement", async () => {
  const opened = [];
  const openChannel = (args) => (opened.push(args), openFleetChannel(args));
  const fx = fixture({ seats: [], grants: { [A1]: HOST_ID, [A2]: HOST_ID }, openChannel });
  await fx.svc.start();
  await fx.reload(fx.approved([grant(A1, "Juniper", "bot-juniper"), grant(A2, "Loom", "bot-loom")]));
  await settle();
  const stale = opened[0];
  await fx.reload(fx.approved([grant(A1, "Juniper", "bot-scout"), grant(A2, "Loom", "bot-loom")]));
  await settle();
  const live = fx.svc.seats.get("scout");
  assert.equal(live.transport, "open");
  // The old channel, still mid-mint when the agent moved, reports late for A1.
  stale.onState(A1, "refused:not_granted");
  stale.onState(A1, "closed:ticket_http_503");
  stale.onBacklog(A1, { unread: 99 });
  stale.onHints(A1, [{ id: "x1", seq: 50, from_agent: "a", request_id: null }]);
  await settle();
  assert.equal(live.transport, "open", "the replacement's transport is not overwritten");
  assert.notEqual(live.unread, 99);
  assert.equal(fx.mails.length, 0, "no wake from a stale channel");
  // The stale channel still speaks for the agent it really serves.
  stale.onState(A2, "closed");
  assert.equal(fx.svc.seats.get("loom").transport, "closed");
  // So the next pass sees a healthy subscription and changes nothing.
  const again = await fx.reload(fx.approved([grant(A1, "Juniper", "bot-scout"), grant(A2, "Loom", "bot-loom")]));
  assert.deepEqual([again.removed, again.added], [[], []]);
  await fx.svc.stop();
});

test("P1-1: a channel reports nothing for an agent dropped while its ticket was out (refused or retry)", async () => {
  for (const answer of ["refused", "retry"]) {
    const pot = fakePot({ grants: { [A2]: HOST_ID } }); // A1 is no longer granted: the ticket refuses it
    let release;
    const gate = new Promise((r) => (release = r));
    const states = [];
    const control = {};
    const ac = new AbortController();
    const fetchImpl = async (...a) => {
      await gate;
      return answer === "retry" ? { status: 503, ok: false, headers: new Headers({ "content-type": "application/json" }) } : pot.fetchImpl(...a);
    };
    const done = openFleetChannel({
      api: "https://pot.example", identity: { tenant: TENANT, hostAgentId: HOST_ID, key: keys.privateKey },
      seats: [A1, A2].map((agent) => ({ agent, spec: { seat: agent }, since: () => 0 })),
      onHints() {}, onState: (a, st) => states.push([a, st]), log() {}, signal: ac.signal,
      fetchImpl, WebSocketImpl: pot.WS, keepaliveMs: 0, sleep: async () => ac.abort(), control,
    });
    control.drop(A1); // a reload replaced A1's seat while the ticket was out
    release();
    await settle();
    ac.abort();
    await done;
    assert.deepEqual(states.filter(([a]) => a === A1), [], `${answer}: nothing said about the dropped agent`);
  }
});

test("P1-2: a config bot whose agent a person stopped (or mupot granted) is never asked for again", () => {
  const fileConfig = { fleets: [{ managed_by: "seatlink init", host: "h", seats: [seatOf(A1, BOTS[0]), seatOf(A2, BOTS[1])] }] };
  const served = new Map(); // A1 was just dropped; A2 is granted but not subscribed yet
  const out = unwokenBots({ fileConfig, host: "h", bots: listed(), served, granted: [grant(A2, "Loom")], stopped: [{ agent_id: A1, stopped_at: "2026-12-19T10:00:00Z" }] });
  assert.deepEqual(out.map((b) => b.id), ["bot-scout"], "Juniper (stopped) and Loom (granted) are not asked for");
});

test("P1-2: the loop does not ask the door for a stopped config bot right after dropping it", async () => {
  const fx = fixture({ seats: [seatOf(A1, BOTS[0])], grants: { [A1]: HOST_ID } });
  await fx.svc.start();
  await settle();
  const asked = [];
  const ac = new AbortController();
  let pass = 0;
  const resolve = async () => {
    if (++pass === 2) ac.abort();
    return fx.approved([], { stopped: [{ agent_id: A1 }], bots: listed(BOTS.slice(0, 1)) });
  };
  await watchGrantReload({ fileConfig: fx.fileConfig, host: "h", resolve, service: fx.svc, askDoor: async (n) => (asked.push(n), null), log: () => {}, signal: ac.signal, sleep: async () => {} });
  assert.equal(fx.svc.seats.has("juniper"), false, "the stopped agent was dropped");
  assert.deepEqual(asked, []);
  await fx.svc.stop();
});

const watching = (seats) => ({ name: "watch", host: "h", host_agent_id: HOST_ID, host_key_file: KEY_FILE, mode: "observe", auth_mode: "oauth-harness", transport: "channel", seats });
for (const [what, other] of Object.entries({
  "its bot": seatOf(A2, BOTS[0]),
  "its agent": seatOf(A1, BOTS[1]),
  "its seat name": { ...seatOf(A2, BOTS[2]), seat: "juniper" },
})) {
  test(`a new grant is woken although a watch-only fleet holds ${what}`, async () => {
    const fx = fixture({ seats: [], grants: { [A1]: HOST_ID, [A2]: HOST_ID }, otherFleet: watching([other]) });
    await fx.svc.start();
    await settle();
    const r = await fx.reload(fx.approved([grant(A1, "Juniper", "bot-juniper")]));
    await settle();
    assert.equal(r.added.length, 1, fx.logs.join("\n"));
    const seat = fx.svc.servedAgents().get(A1);
    assert.equal(seat.fleet, fx.fleet.name);
    assert.equal(seat.spec.bot_id, "bot-juniper");
    assert.equal(fx.pot.check(), 0, "one consumer for each agent");
    await fx.svc.stop();
  });
}

test("the bot a watch-only seat holds is still asked for while it has no seat that wakes", async () => {
  const fileConfig = { fleets: [{ name: "f", managed_by: "seatlink init", host: "h", mode: "live", seats: [] }, watching([seatOf(A2, BOTS[0])])] };
  const served = new Map([[A2, { fleet: "watch", spec: seatOf(A2, BOTS[0]) }]]);
  const got = unwokenBots({ fileConfig, host: "h", bots: listed(), served, granted: [], stopped: [] });
  assert.deepEqual(got.map((b) => b.id), BOTS.map((b) => b.id));
});

test("a bot that is on in the managed fleet stays although another seat there for it is switched off", async () => {
  const fx = fixture({ seats: [seatOf(A1, BOTS[0]), { ...seatOf(A2, BOTS[0]), seat: "juniper-old", enabled: false }], grants: { [A1]: HOST_ID } });
  await fx.svc.start();
  await settle();
  const r = await fx.reload(fx.approved([grant(A1, "Juniper", "bot-juniper")]));
  assert.deepEqual(r.removed, [], fx.logs.join("\n"));
  assert.deepEqual([...fx.svc.seats.keys()], ["juniper"]);
  await fx.svc.stop();
});

test("at the start with grant_reload, a seat that only watches holds neither its bot nor its agent", async () => {
  const srv = approvalServer({ tenant: TENANT, publicOrigin: "https://pot.example" });
  srv.register(publicXOf(loadHostKey(KEY_FILE)), HOST_ID);
  srv.whoami.grant(HOST_ID, grant(A1, "Alpha"));
  for (const name of ["w", "alpha"]) {
    const mine = { name: "f", managed_by: "seatlink init", host: "h", host_key_file: KEY_FILE, seats: [seatOf(A1, BOTS[0])] };
    const watch = watching([{ ...seatOf(A1, BOTS[0]), seat: name }]);
    const config = { mupot_tenant: TENANT, mupot_api_url: "https://pot.example", grant_reload: true, fleets: [watch, mine] };
    const res = await resolveGrantedSeats({ config, host: "h", fetchImpl: srv.fetchImpl, listBots: async () => listed(), explicit: true });
    assert.equal(res.state, "approved", res.reason);
    assert.deepEqual(res.config.fleets[1].seats.map((s) => s.mupot_agent_id), [A1], name);
  }
});
