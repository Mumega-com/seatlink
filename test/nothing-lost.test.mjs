// The rule: what worked before a command works after it, unless a person stopped it.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { world, grant, seat, bot, aid, fakeRun, API, TENANT, HOUR } from "./fixtures/computer.mjs";
import { main as cliMain } from "../lib/setup/cli.mjs";
import { makeTestIo } from "../lib/setup/io.mjs";
import { watchGrantReload } from "../lib/grant-reload.mjs";
import { resolveGrantedSeats } from "../lib/grant-watch.mjs";
import { recheckConfigBeforeSave } from "../lib/setup/connect.mjs";
import { createApprovalCache } from "../lib/approval-link.mjs";
import { loadHostKey } from "../lib/channel.mjs";

const v1 = { v1Only: true };
const served = (w) => w.woken().sort();
const stopOf = (n) => ({ agent_id: aid(n), stopped_at: "2026-01-01T00:00:00Z", orca_bot_id: null });

async function init(w, answers = [], args = []) {
  const io = makeTestIo([...answers, "", "", "", "", "", "", ""]);
  io.interactive = true;
  const code = await cliMain(["init", ...args], { io, home: w.home, env: { HOME: w.home }, siblingConfig: "/nonexistent/x", platform: "linux", uid: process.getuid(), hostName: "example-host", orcaCli: "/usr/bin/orca", node: "/usr/bin/node", nodeVersion: "v22.14.0", pluginDir: path.join(import.meta.dirname, ".."), stateDir: path.join(w.home, "state"), run: fakeRun(w), fetchImpl: w.fetchImpl });
  return { code, text: io.text() };
}

// F1: the states in which mupot's answer does not match a working seat cleanly.
const unclear = {
  "a second granted agent with the same name": { granted: [grant("Alpha", 1), grant("Alpha", 2, { slug: "alpha-2" })] },
  "a second agent that kept the slug": { granted: [grant("Alpha", 1, { slug: "alpha-2" }), grant("Old helper", 2, { slug: "alpha" })] },
  "an agent whose label names the bot": { granted: [grant("Alpha", 1), grant("Support", 2, { runtime: "claude-code (Orca bot Alpha)" })] },
  "a bot id this computer does not have": { granted: [grant("Alpha", 1, { orca_bot_id: "bot-alpha-old" })] },
  "an agent id in capitals in the file": { granted: [grant("Support", 1)], id: aid(1).toUpperCase() },
  "a mupot that sends no grant list": { granted: undefined },
};
for (const [name, c] of Object.entries(unclear)) {
  for (const args of [[], ["--plugin"]]) {
    test(`connect ${args.join(" ")}: ${name} does not remove the seat that works`, async () => {
      const w = world({ bots: [bot("Alpha"), bot("Beta")], granted: c.granted ?? [], server: v1,
        fleets: (w) => [w.managed([{ ...seat("Alpha", 1), mupot_agent_id: c.id ?? aid(1), bot_mail_type: "question" }])], extra: args.length ? { serve: undefined } : {} });
      if (!c.granted) w.whoamiAnswer = () => new Response(JSON.stringify({ ok: true, agent_id: "11111111-2222-4333-8444-555555555555", tenant: TENANT }), { status: 200, headers: { "content-type": "application/json" } });
      const r = await w.connect({ args });
      // Without a grant list nothing can be decided, and connect writes nothing.
      assert.equal(r.code, c.granted ? 0 : 1, r.text);
      assert.deepEqual(served(w), [`Alpha<-${(c.id ?? aid(1)).slice(-2)}`], r.text);
      assert.equal(w.config().fleets[0].seats[0].bot_mail_type, "question", "the seat is kept as it was");
      if (c.granted) assert.doesNotMatch(r.text, /Not approved: Alpha|Requested bots: Alpha/);
      assert.doesNotMatch(r.text, /No approved bots are mapped/);
      if (c.granted && !c.id) assert.equal(r.out.filter((l) => /Kept Alpha as it was/.test(l)).length, 1, r.text);
    });
  }
}

test("a seat goes when mupot stopped its agent, no longer grants it, or the bot is gone from Orca", async () => {
  for (const [why, o] of Object.entries({
    stopped: { bots: ["Alpha", "Beta"], granted: [grant("Beta", 2)], stopped: [stopOf(1)] },
    "not granted": { bots: ["Alpha", "Beta"], granted: [grant("Beta", 2)] },
    gone: { bots: ["Beta"], granted: [grant("Alpha", 1), grant("Beta", 2)] },
  })) {
    const w = world({ bots: o.bots.map((n) => bot(n)), granted: o.granted, stopped: o.stopped, server: v1, fleets: (w) => [w.managed([seat("Alpha", 1), seat("Beta", 2)])] });
    const r = await w.connect();
    assert.equal(r.code, 0, r.text);
    assert.deepEqual(served(w), ["Beta<-02"], why);
  }
});

test("init keeps a working seat that no longer matches cleanly", async () => {
  const w = world({ bots: [bot("Alpha"), bot("Beta")], granted: [grant("Alpha", 1, { orca_bot_id: "bot-alpha-old" })], server: v1, fleets: (w) => [w.managed([{ ...seat("Alpha", 1), bot_mail_type: "question" }])] });
  const r = await init(w);
  assert.equal(r.code, 0, r.text);
  assert.deepEqual(served(w), ["Alpha<-01"], r.text);
  assert.equal(w.config().fleets[0].seats[0].bot_mail_type, "question");
});

test("F2: the fleet of another computer in the same file is kept as it is", async () => {
  const other = (w) => w.managed([seat("Laptop", 5), seat("Alpha", 7, { enabled: false })], { name: "laptop", host: "other-host", host_key_file: "/x/other.jwk", host_agent_id: "22222222-2222-4333-8444-555555555555" });
  for (const mine of [true, false]) {
    for (const run of ["connect", "init"]) {
      const w = world({ bots: [bot("Alpha"), bot("Beta")], granted: [grant("Alpha", 1)], server: v1, fleets: (w) => [...(mine ? [w.managed([])] : []), other(w)] });
      const before = w.config().fleets.at(-1);
      const r = run === "connect" ? await w.connect() : await init(w);
      assert.equal(r.code, 0, r.text);
      assert.deepEqual(w.config().fleets.find((f) => f.host === "other-host"), before, `${run} ${mine}`);
      assert.deepEqual(served(w), ["Alpha<-01"], `${run} ${mine}: ${r.text}`);
    }
  }
});

test("a computer whose name changed keeps one fleet, the one with its host id", async () => {
  const w = world({ bots: [bot("Alpha")], granted: [grant("Alpha", 1)], server: v1, fleets: (w) => [w.managed([seat("Alpha", 1, { bot_mail_type: "question" })], { host: "old-name", flight_reporting: true })] });
  const r = await w.connect();
  assert.equal(r.code, 0, r.text);
  assert.equal(w.config().fleets.length, 1);
  assert.equal(w.config().fleets[0].host, "example-host");
  assert.equal(w.config().fleets[0].flight_reporting, true);
  assert.equal(w.config().fleets[0].seats[0].bot_mail_type, "question");
});

// A switched-off seat in a hand-made fleet says only that that fleet does not wake the bot: it is how a
// bot is moved to connect. Only the managed fleet's switched-off seat means "do not wake this bot".
const handOff = (n) => ({ name: "hand", host: "example-host", mode: "live", seats: [seat("Alpha", n, { enabled: false, seat: "alpha-old" })] });

test("G1: a bot moved from a hand-made fleet keeps its wake, in every command", async () => {
  for (const handAgent of [1, 7]) {
    for (const bots of [["Alpha"], ["Alpha", "Beta"]]) {
      for (const how of ["connect", "--plugin", "init"]) {
        const w = world({ bots: bots.map((n) => bot(n)), granted: [grant("Alpha", 1)], server: v1,
          fleets: (w) => [handOff(handAgent), w.managed([seat("Alpha", 1)])], extra: how === "--plugin" ? { serve: undefined } : {} });
        const r = how === "init" ? await init(w) : await w.connect({ args: how === "connect" ? [] : [how] });
        const why = `${handAgent} ${bots} ${how}\n${r.text}`;
        assert.equal(r.code, 0, why);
        assert.deepEqual(served(w), ["Alpha<-01"], why);
        assert.deepEqual((await w.service({ hours: 2 })).served, ["Alpha"], why);
      }
    }
  }
});

test("G1, G6: the service wakes a bot that a hand-made fleet holds switched off, and a new one is connected", async () => {
  for (const explicit of [false, true]) {
    const w = world({ bots: [bot("Alpha")], granted: [grant("Alpha", 1, explicit ? { orca_bot_id: "bot-alpha" } : {})], server: v1, fleets: (w) => [handOff(1), w.managed([])] });
    const res = await resolveGrantedSeats({ config: w.config(), host: "example-host", fetchImpl: w.fetchImpl, listBots: async () => ({ ok: true, bots: w.bots }), explicit });
    assert.deepEqual(res.config.fleets[1].seats.map((x) => x.bot_name), ["Alpha"], `explicit ${explicit}`);
  }
  const w = world({ bots: [bot("Alpha")], granted: [grant("Alpha", 1)], server: v1, fleets: (w) => [handOff(7), w.managed([])] });
  assert.equal((await w.connect()).code, 0);
  assert.deepEqual(served(w), ["Alpha<-01"]);
});

test("G1: a bot a hand-made fleet holds switched off is asked for, by connect and by the service", async () => {
  for (const extra of [{}, { grant_reload: true }]) {
    const w = world({ bots: [bot("Beta"), bot("Alpha")], granted: [grant("Beta", 2)], extra, server: v1, fleets: (w) => [handOff(1), w.managed([seat("Beta", 2)])] });
    if (extra.grant_reload) await reload(w, { hours: 1 }); else await w.service({ hours: 1 });
    assert.deepEqual(w.asked[0]?.bots, ["Alpha"], JSON.stringify(extra));
  }
  const w = world({ bots: [bot("Beta"), bot("Alpha")], granted: [grant("Beta", 2)], server: v1, fleets: (w) => [handOff(1), w.managed([seat("Beta", 2)])] });
  await w.connect();
  assert.deepEqual(w.asked[0]?.bots, ["Alpha"]);
});

test("G1: in the managed fleet itself, a seat that is on stays beside a switched-off seat of the same bot", async () => {
  for (const how of ["connect", "--plugin", "init"]) {
    for (const bots of [["Alpha"], ["Alpha", "Beta"]]) {
      const w = world({ bots: bots.map((n) => bot(n)), granted: [grant("Alpha", 1)], server: v1,
        fleets: (w) => [w.managed([seat("Alpha", 7, { enabled: false, seat: "alpha-old" }), seat("Alpha", 1)])], extra: how === "--plugin" ? { serve: undefined } : {} });
      const r = how === "init" ? await init(w) : await w.connect({ args: how === "connect" ? [] : [how] });
      assert.deepEqual(served(w), ["Alpha<-01"], `${how} ${bots}\n${r.text}`);
    }
  }
});

test("a bot switched off in the managed fleet is not woken by a new seat, and init says it is off", async () => {
  for (const run of ["connect", "init"]) {
    const w = world({ bots: [bot("Off")], granted: [grant("Off", 9)], server: v1, fleets: (w) => [w.managed([seat("Off", 8, { enabled: false })])] });
    const r = run === "connect" ? await w.connect() : await init(w);
    assert.equal(r.code, 0, r.text);
    assert.deepEqual(served(w), [], r.text);
    assert.match(r.text, /Switched off in your config, so not woken: Off\./, r.text);
    assert.doesNotMatch(r.text, /Your admin approves your bots/);
    const s = await w.service({ hours: 1 });
    assert.doesNotMatch(s.logs.join("\n"), /no Orca bot here/);
  }
});

const watchOnly = (seats) => ({ name: "watch", host: "example-host", mode: "observe", transport: "channel", auth_mode: "oauth-harness", seats });

test("G2: a hand-made fleet that only watches takes nothing from the managed fleet", async () => {
  for (const other of [seat("Alpha", 6, { seat: "w" }), seat("Other", 1, { seat: "w" })]) {
    for (const how of ["connect", "init"]) {
      const w = world({ bots: [bot("Alpha"), bot("Other")], granted: [grant("Alpha", 1)], server: v1, fleets: (w) => [watchOnly([other]), w.managed([seat("Alpha", 1)])] });
      const r = how === "init" ? await init(w) : await w.connect();
      assert.equal(r.code, 0, `${how}\n${r.text}`);
      assert.deepEqual(w.config().fleets.find((f) => f.name === "f").seats.map((x) => x.bot_name), ["Alpha"], `${how}\n${r.text}`);
      assert.doesNotMatch(r.text, /already woken by your fleet/, r.text);
    }
  }
});

test("G5: an agent that moved here is served although a fleet of another computer still names it", async () => {
  const far = { name: "far", host: "other-host", mode: "live", seats: [seat("Alpha", 1, { seat: "far" })] };
  const w = world({ bots: [bot("Alpha")], granted: [grant("Alpha", 1)], server: v1, fleets: (w) => [far, w.managed([])] });
  const res = await resolveGrantedSeats({ config: w.config(), host: "example-host", fetchImpl: w.fetchImpl, listBots: async () => ({ ok: true, bots: w.bots }) });
  assert.deepEqual(res.config.fleets[1].seats.map((x) => x.bot_name), ["Alpha"]);
});

test("G7: a stopped bot that is left out is named, with where it is allowed again", async () => {
  const line = /Not woken: Beta\. Its agent was stopped in mupot; you can allow it again on that agent's page in mupot\./;
  for (const how of ["connect", "--plugin", "init"]) {
    const w = world({ bots: [bot("Alpha"), bot("Beta")], granted: [grant("Alpha", 1)], stopped: [stopOf(2)], server: v1,
      fleets: (w) => [w.managed([seat("Alpha", 1), seat("Beta", 2)])], extra: how === "--plugin" ? { serve: undefined } : {} });
    for (const again of [1, 2]) {
      const r = how === "init" ? await init(w) : await w.connect({ args: how === "connect" ? [] : [how] });
      assert.match(r.text, line, `${how} ${again}\n${r.text}`);
    }
  }
});

test("two approved agents fit one bot without a seat: the bot is not called not approved", async () => {
  const w = world({ bots: [bot("Alpha")], granted: [grant("Alpha", 1), grant("Alpha", 2, { slug: "alpha-2" })], server: v1, fleets: (w) => [w.managed([])] });
  const r = await w.connect();
  assert.doesNotMatch(r.text, /Not approved: Alpha/, r.text);
  assert.deepEqual(w.asked, [], r.text);
});

test("F9: keys a person set in the managed fleet stay", async () => {
  for (const run of ["connect", "init"]) {
    const w = world({ bots: [bot("Alpha"), bot("Scratch")], granted: [grant("Alpha", 1)], server: v1, fleets: (w) => [w.managed([seat("Alpha", 1)], { flight_reporting: true, orca_mail_bridge: true, mode: "shadow" })] });
    const r = run === "connect" ? await w.connect() : await init(w);
    assert.equal(r.code, 0, r.text);
    const f = w.config().fleets[0];
    assert.deepEqual([f.flight_reporting, f.orca_mail_bridge, f.mode], [true, true, "shadow"], run);
  }
});

test("F4: a stopped bot is not asked for, also after connect has removed its seat", async () => {
  const w = world({ bots: [bot("Alpha"), bot("Beta")], granted: [grant("Alpha", 1)], stopped: [stopOf(2)], server: v1, fleets: (w) => [w.managed([seat("Alpha", 1), seat("Beta", 2)])] });
  await w.service({ hours: 3 });
  assert.equal((await w.connect()).code, 0);
  assert.equal((await w.connect()).code, 0);
  await w.service({ hours: 30 });
  assert.deepEqual(w.asked, []);
  assert.deepEqual(served(w), ["Alpha<-01"]);
  // Granted again: it is woken again, and nothing is remembered about the stop.
  w.granted.push(grant("Beta", 2));
  w.stopped.length = 0;
  await w.connect();
  assert.deepEqual(served(w), ["Alpha<-01", "Beta<-02"]);
  assert.equal(w.config().fleets[0].stopped_seats, undefined);
});

const noBots = () => new Response(JSON.stringify({ error: "no_bots_to_add" }), { status: 409, headers: { "content-type": "application/json" } });
const refuseDoor = (w) => {
  const f = w.fetchImpl;
  const calls = { n: 0 };
  w.fetchImpl = async (u, i) => (String(u).endsWith("/approval-request") ? (calls.n++, noBots()) : f(u, i));
  return calls;
};

test("F4: no_bots_to_add is a no, asked once, and connect goes on", async () => {
  const w = world({ bots: [bot("Alpha"), bot("Beta")], granted: [grant("Alpha", 1)], server: v1, fleets: (w) => [w.managed([seat("Alpha", 1)])] });
  const calls = refuseDoor(w);
  await w.service({ hours: 3 });
  assert.equal(calls.n, 1, "not every five minutes");
  const r = await w.connect();
  assert.equal(r.code, 0, r.text);
  assert.match(r.text, /mupot will not take a request for: Beta/);
  assert.doesNotMatch(r.text, /used already/);
});

async function reload(w, { hours, tick = () => {}, askDoor = null }) {
  const config = w.config();
  const served = config.fleets.find((f) => f.name === "f").seats[0];
  const map = new Map([[served.mupot_agent_id, { fleet: "f", name: served.seat, spec: served, transport: "open" }]]);
  const service = { servedAgents: () => map, reloadSeats: async () => ({ added: [], removed: [], skipped: [], restart: false }) };
  const ac = new AbortController();
  const end = w.clock.t + hours * HOUR;
  const cache = createApprovalCache({ now: () => w.clock.t });
  const listBots = async () => ({ ok: true, bots: w.bots });
  await watchGrantReload({ fileConfig: config, host: "example-host", service, log: () => {}, signal: ac.signal, now: () => w.clock.t,
    resolve: () => resolveGrantedSeats({ config, host: "example-host", fetchImpl: w.fetchImpl, listBots, approvals: cache, explicit: true }),
    askDoor: askDoor ?? ((bots) => cache.ask({ api: API, tenant: TENANT, key: loadHostKey(w.keyFile), computer: "example-host", bots, fetchImpl: w.fetchImpl })),
    sleep: async (ms) => { w.clock.t += ms; tick((w.clock.t - w.clock.start) / HOUR); if (w.clock.t > end) ac.abort(); } });
  return w.asked.filter((a) => a.v === 1).map((a) => [Math.floor(a.hour), a.bots.join()]);
}

test("F5: with grant_reload a paused bot is not asked for, and a new bot does not replace the open link", async () => {
  const w = world({ bots: [bot("Alpha"), bot("Beta"), bot("Sleepy", { paused: true })], granted: [grant("Alpha", 1)], extra: { grant_reload: true }, server: v1, fleets: (w) => [w.managed([seat("Alpha", 1)])] });
  const asked = await reload(w, { hours: 30, tick: (h) => { if (h > 2 && w.bots.length === 3) w.bots = [...w.bots, bot("Gamma")]; } });
  assert.deepEqual(asked.map((a) => a[1]), ["Beta", "Beta,Gamma"]);
  assert.ok(asked[1][0] >= 24, "only once the first request has run out");
});

test("F6: while Orca's list cannot be read, nothing restarts", async () => {
  const w = world({ bots: [bot("Alpha"), bot("Beta"), bot("Scratch")], granted: [grant("Alpha", 1), grant("Beta", 2)], server: v1, fleets: (w) => [w.managed([seat("Alpha", 1)])] });
  const s = await w.service({ hours: 72, tick: (h, w) => { w.orcaDown = h >= 40 && h < 46; } });
  assert.ok(s.restarts.every((r) => r.hour < 40), JSON.stringify(s.restarts));
});

test("F8: with no bot approved, a computer restarted every 12 hours still asks, and a new bot joins the old one", async () => {
  const w = world({ bots: [bot("Scratch")], granted: [], server: v1, fleets: (w) => [w.managed([])] });
  await w.service({ hours: 48, restartEveryHours: 12 });
  assert.ok(w.asked.length >= 2, JSON.stringify(w.asked));
  const n = w.asked.length;
  w.bots = [...w.bots, bot("Gamma")];
  await w.service({ hours: 2 });
  assert.ok(w.asked.length > n);
  assert.ok(w.asked.slice(n).every((a) => a.bots.includes("Scratch")), JSON.stringify(w.asked.slice(n)));
});

// F7: each sentence only where it is true.
test("F7: a decision that is a stop is not called an approval", async () => {
  const w = world({ bots: [bot("Alpha"), bot("Beta")], granted: [grant("Alpha", 1, { orca_bot_id: "bot-alpha" })], server: {} });
  const r = await w.connect({ args: ["--plugin", "--json"], tick: (n, w) => { if (n === 2) w.stopped.push({ ...stopOf(2), orca_bot_id: "bot-beta" }); } });
  assert.equal(r.code, 0, r.text);
  assert.equal(JSON.parse(r.text).approval.status, "stopped");
});

test("F7: no word about waking the others when none is woken", async () => {
  const w = world({ bots: [bot("Alpha"), bot("Beta")], granted: [], enrolled: false, server: {} });
  const r = await w.connect({ tick: (n, w) => { if (n === 1) { w.approveComputer(); w.granted.push(grant("Helper", 1)); } } });
  assert.match(r.text, /Seatlink wakes no bot yet/);
  assert.doesNotMatch(r.text, /wakes the (others|rest)|within a day/);
});

test("F7: with grant_reload the end does not promise a wake", async () => {
  const w = world({ bots: [bot("Alpha"), bot("Beta")], granted: [grant("Alpha", 1)], extra: { grant_reload: true }, server: v1, fleets: (w) => [w.managed([seat("Alpha", 1)])] });
  const r = await w.connect();
  assert.match(r.text, /Approve the new bots here .* Run `seatlink doctor` afterwards/);
  assert.doesNotMatch(r.text, /From then on/);
});

test("F10: the look after the decision must be an answer with a grant list, or the first one stands", async () => {
  for (const bad of [{ status: 503, body: { error: "unavailable" } }, { status: 200, body: { ok: true, agent_id: "11111111-2222-4333-8444-555555555555", tenant: TENANT } }]) {
    const w = world({ bots: [bot("Alpha"), bot("Beta")], granted: [], enrolled: false, server: {} });
    const r = await w.connect({ tick: (n, w) => {
      if (n === 1) { w.approveComputer(); w.granted.push(grant("Alpha", 1)); }
      if (n === 2) w.whoamiAnswer = () => new Response(JSON.stringify(bad.body), { status: bad.status, headers: { "content-type": "application/json" } });
    } });
    assert.equal(r.code, 0, r.text);
    assert.deepEqual(served(w), ["Alpha<-01"], `${bad.status}`);
  }
});

test("F10: --plugin without an answer leaves the approval pending", async () => {
  const w = world({ bots: [bot("Alpha"), bot("Beta")], granted: [grant("Alpha", 1)], server: {} });
  const r = await w.connect({ args: ["--plugin", "--json"] });
  assert.equal(JSON.parse(r.text).approval.status, "pending");
});

test("F11: when the service cannot be installed, --json still has the link and the code", async () => {
  const w = world({ bots: [bot("Alpha"), bot("Beta")], granted: [grant("Alpha", 1)], server: {} });
  const r = await w.connect({ args: ["--json"], deps: { node: '/usr/bin/no"de' } });
  assert.equal(r.code, 1);
  const out = JSON.parse(r.text);
  assert.match(out.approval.url, /\/computers\/approve\//);
  assert.ok(out.approval.code);
});

test("F10: a seat switched off on another computer holds no bot back here", async () => {
  const w = world({ bots: [bot("Alpha"), bot("Scratch")], granted: [grant("Alpha", 1)], server: v1,
    fleets: (w) => [{ name: "far", host: "other-host", seats: [seat("Alpha", 1, { enabled: false }), seat("Scratch", 3, { enabled: false })] }, w.managed([])] });
  const r = await w.connect();
  assert.deepEqual(served(w), ["Alpha<-01"], r.text);
  assert.deepEqual(w.asked.at(-1).bots, ["Scratch"]);
});

test("F10: before a run-out request is made again, a grant found restarts and a bad answer asks nothing", async () => {
  for (const found of [true, false]) {
    const w = world({ bots: [bot("Alpha"), bot("Scratch")], granted: [grant("Alpha", 1)], server: v1, fleets: (w) => [w.managed([seat("Alpha", 1)])] });
    const s = await w.service({ hours: 30, maxRestarts: 1, tick: (h, w, ms) => {
      if (h < 24 || ms < 4 * 60_000 || w.armed) return;
      w.armed = true;
      if (found) w.granted.push(grant("Scratch", 2));
      else w.whoamiAnswer = () => new Response("{}", { status: 503, headers: { "content-type": "application/json" } });
    } });
    assert.equal(w.asked.filter((a) => a.v === 1).length, 1, `${found}`);
    assert.equal(s.restarts.length, found ? 1 : 0);
  }
});

test("F10: grant_reload counts a run-out date as a day, and a refusal is not asked again", async () => {
  for (const answer of [(now) => ({ ok: true, url: `${API}/x`, expiresAt: now - 1 }), () => ({ ok: false, reason: "no_bots_to_add", retry: false })]) {
    const w = world({ bots: [bot("Alpha"), bot("Beta")], granted: [grant("Alpha", 1)], extra: { grant_reload: true }, server: v1, fleets: (w) => [w.managed([seat("Alpha", 1)])] });
    const asked = [];
    await reload(w, { hours: 30, askDoor: async () => { asked.push((w.clock.t - w.clock.start) / HOUR); return answer(w.clock.t); } });
    const ok = answer(0).ok;
    assert.equal(asked.length, ok ? 2 : 1, JSON.stringify(asked));
    if (ok) assert.ok(asked[1] - asked[0] >= 24);
  }
});

test("a bot mupot names for an agent is not woken by the reload when a person switched it off", async () => {
  const w = world({ bots: [bot("Off")], granted: [grant("Off", 9, { orca_bot_id: "bot-off" })], server: v1, fleets: (w) => [w.managed([seat("Off", 8, { enabled: false })])] });
  const res = await resolveGrantedSeats({ config: w.config(), host: "example-host", fetchImpl: w.fetchImpl, listBots: async () => ({ ok: true, bots: w.bots }), explicit: true });
  assert.deepEqual(res.config.fleets[0].seats.filter((s) => s.enabled !== false), []);
});

test("a seat taken over by a hand-made fleet that wakes is not kept twice", async () => {
  for (const hand of [seat("Alpha", 6), seat("Other", 1)]) {
    const w = world({ bots: [bot("Alpha"), bot("Other")], granted: [grant("Alpha", 1)], server: v1, fleets: (w) => [{ name: "hand", host: "example-host", mode: "live", seats: [hand] }, w.managed([seat("Alpha", 1)])] });
    const r = await w.connect();
    assert.deepEqual(w.config().fleets.find((f) => f.name === "f").seats.filter((s) => s.enabled !== false), [], r.text);
  }
});

// Beta had a seat, a person stopped its agent, and the seat is gone: only the remembered stop knows it.
const remembered = (w) => [w.managed([seat("Alpha", 1)], { stopped_seats: [{ agent_id: aid(2), bot_id: "bot-beta", bot_name: "Beta" }] })];

test("F4: connect does not ask for a bot it remembers as stopped, without the service having run", async () => {
  // mupot lists stops only while connect-and-wake is on, so the memory has to hold without the list too.
  for (const stopped of [[stopOf(2)], []]) {
    const w = world({ bots: [bot("Alpha"), bot("Beta")], granted: [grant("Alpha", 1)], stopped, server: v1, fleets: remembered });
    const r = await w.connect();
    assert.equal(r.code, 0, r.text);
    assert.deepEqual(w.asked, [], r.text);
  }
});

test("F4: grant_reload does not ask for a bot it remembers as stopped", async () => {
  const w = world({ bots: [bot("Alpha"), bot("Beta")], granted: [grant("Alpha", 1)], stopped: [stopOf(2)], extra: { grant_reload: true }, server: v1, fleets: remembered });
  assert.deepEqual(await reload(w, { hours: 30 }), []);
});

test("F1: init names a seat it keeps without a clear match", async () => {
  const w = world({ bots: [bot("Alpha")], granted: [grant("Alpha", 1, { orca_bot_id: "bot-gone" })], server: v1, fleets: (w) => [w.managed([seat("Alpha", 1)])] });
  const r = await init(w);
  assert.match(r.text, /Kept Alpha as it was/, r.text);
  assert.deepEqual(served(w), ["Alpha<-01"]);
});

test("an agent whose only fitting bot already has a kept seat is not reported as unclear", async () => {
  const w = world({ bots: [bot("Alpha")], granted: [grant("Alpha", 1), grant("Alpha", 2, { slug: "alpha-2" })], server: v1, fleets: (w) => [w.managed([seat("Alpha", 1)])] });
  for (const r of [await w.connect(), await init(w)]) assert.doesNotMatch(r.text, /More than one Orca bot|no Orca bot here|not woken/, r.text);
});

test("init and doctor do not name a switched-off bot in a new computer's request", async () => {
  for (const command of ["init", "doctor"]) {
    const w = world({ bots: [bot("Alpha"), bot("Off")], enrolled: false, server: v1, fleets: (w) => [w.managed([seat("Off", 8, { enabled: false })])] });
    if (command === "init") await init(w);
    else await cliMain(["doctor"], { io: makeTestIo(), home: w.home, env: { HOME: w.home }, siblingConfig: "/nonexistent/x", platform: "linux", uid: process.getuid(), hostName: "example-host", orcaCli: "/usr/bin/orca", node: "/usr/bin/node", nodeVersion: "v22.14.0", pluginDir: path.join(import.meta.dirname, ".."), stateDir: path.join(w.home, "state"), run: fakeRun(w), fetchImpl: w.fetchImpl });
    assert.ok(w.asked.length, command);
    for (const a of w.asked) assert.deepEqual(a.bots, ["Alpha"], command);
  }
});

test("an approved computer still fails when the code of the request is not its own", async () => {
  const w = world({ bots: [bot("Alpha"), bot("Beta")], granted: [grant("Alpha", 1)], server: { mismatchCode: "ZZZZ-ZZZZ" }, fleets: (w) => [w.managed([seat("Alpha", 1)])] });
  const before = JSON.stringify(w.config());
  const r = await w.connect();
  assert.equal(r.code, 1, r.text);
  assert.equal(JSON.stringify(w.config()), before);
});

// A fleet made by hand that only watches holds neither a bot nor an agent: a new seat is given for
// what it names, by every command, and the command ends well.
const newBeside = { "the same bot": seat("Alpha", 6, { seat: "w" }), "the same agent": seat("Other", 1, { seat: "w" }) };
for (const [what, other] of Object.entries(newBeside)) {
  for (const how of ["connect", "--plugin", "init"]) {
    test(`a new seat beside a watch-only fleet that names ${what}: ${how}`, async () => {
      const w = world({ bots: [bot("Alpha"), bot("Other")], granted: [grant("Alpha", 1)], server: v1,
        fleets: (w) => [watchOnly([other]), w.managed([])], extra: how === "--plugin" ? { serve: undefined } : {} });
      const r = how === "init" ? await init(w) : await w.connect({ args: how === "connect" ? [] : [how] });
      assert.equal(r.code, 0, r.text);
      assert.deepEqual(w.config().fleets.find((f) => f.name === "f").seats.map((s) => `${s.bot_name}<-${s.mupot_agent_id.slice(-2)}`), ["Alpha<-01"], r.text);
      assert.doesNotMatch(r.text, /already woken by|already used by/, r.text);
    });
  }
  test(`a new seat beside a watch-only fleet that names ${what}: the start of the service`, async () => {
    const w = world({ bots: [bot("Alpha"), bot("Other")], granted: [grant("Alpha", 1)], server: v1, fleets: (w) => [watchOnly([other]), w.managed([])] });
    const res = await resolveGrantedSeats({ config: w.config(), host: "example-host", fetchImpl: w.fetchImpl, listBots: async () => ({ ok: true, bots: w.bots }) });
    assert.deepEqual(res.config.fleets[1].seats.map((s) => s.bot_name), ["Alpha"]);
  });
}

test("init leaves a live fleet of another computer out of its last check", async () => {
  const far = { name: "far", host: "other-host", mode: "live", seats: [seat("Alpha", 1, { seat: "far" })] };
  const w = world({ bots: [bot("Alpha")], granted: [grant("Alpha", 1)], server: v1, fleets: (w) => [far, w.managed([])] });
  const r = await init(w);
  assert.equal(r.code, 0, r.text);
  assert.deepEqual(served(w), ["Alpha<-01"], r.text);
});

test("the address and workspace are not changed under a managed fleet of another computer", async () => {
  const far = (w) => w.managed([seat("Laptop", 5)], { name: "laptop", host: "other-host", host_key_file: "/x/other.jwk", host_agent_id: "22222222-2222-4333-8444-555555555555" });
  for (const mine of [true, false]) {
    for (const [key, value] of [["mupot_tenant", "old-tenant"], ["mupot_api_url", "https://old.example"]]) {
      for (const how of ["connect", "--plugin", "init"]) {
        const w = world({ bots: [bot("Alpha")], granted: [grant("Alpha", 1)], server: v1, fleets: (w) => [...(mine ? [w.managed([])] : []), far(w)],
          extra: { [key]: value, ...(how === "--plugin" ? { serve: undefined } : {}) } });
        const before = w.config();
        const r = how === "init" ? await init(w, [], ["--api", API, "--tenant", TENANT]) : await w.connect({ args: how === "connect" ? [] : [how] });
        const why = `${mine} ${key} ${how}\n${r.text}`;
        assert.equal(r.code, 1, why);
        assert.match(r.text, /one (config )?file (serves|has) one mupot/, why);
        assert.deepEqual(w.config(), before, why);
      }
    }
  }
});

test("a fleet of another computer added while connect waits stops the change of workspace", () => {
  const w = world({ bots: [bot("Alpha")], fleets: (w) => [w.managed([])], extra: { mupot_tenant: "old-tenant" } });
  const initialConfig = w.config();
  w.writeConfig({ ...initialConfig, fleets: [...initialConfig.fleets, w.managed([], { name: "laptop", host: "other-host" })] });
  const deps = { env: { HOME: w.home }, home: w.home, siblingConfig: "/nonexistent/x" };
  const r = recheckConfigBeforeSave({ deps, initialConfig, api: API, tenant: TENANT, host: "example-host" });
  assert.equal(r.code, "multi_pot_conflict", JSON.stringify(r));
});

test("a bot a live fleet of the person wakes is not called not woken", async () => {
  const hand = (n) => ({ name: "hand", host: "example-host", mode: "live", transport: "channel", auth_mode: "oauth-harness", seats: [seat("Alpha", n, { seat: "h" })] });
  for (const how of ["connect", "init"]) {
    for (const [mine, stopped] of [[[seat("Alpha", 1, { enabled: false })], []], [[seat("Alpha", 1)], [stopOf(1)]]]) {
      const w = world({ bots: [bot("Alpha")], granted: [], stopped, server: v1, fleets: (w) => [hand(7), w.managed(mine)] });
      const r = how === "init" ? await init(w) : await w.connect();
      assert.doesNotMatch(r.text, /so not woken: Alpha|Not woken: Alpha/, `${how}\n${r.text}`);
    }
  }
});

test("the service asks for a bot that only a watch-only fleet names", async () => {
  const w = world({ bots: [bot("Alpha"), bot("Other")], granted: [], fleets: (w) => [watchOnly([seat("Alpha", 6, { seat: "w" })]), w.managed([])] });
  await w.service({ hours: 1 });
  assert.deepEqual(w.asked[0]?.bots, ["Alpha", "Other"], JSON.stringify(w.asked));
});
