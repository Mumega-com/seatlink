// A bot that is here, is not paused and is allowed in mupot is woken within five minutes, without a
// restart by hand, whatever came first. One table over watchGrants with its own clock and a fake
// mupot and Orca. The test restarts the service when watchGrants asks, as the service manager does.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHostKey } from "../lib/setup/hostkey.mjs";
import { resolveGrantedSeats, watchGrants } from "../lib/grant-watch.mjs";
import { createApprovalCache } from "../lib/approval-link.mjs";
import { MANAGED_BY, seatFor } from "../lib/grant-seats.mjs";
import { approvalServer } from "./fixtures/approval-server.mjs";

const API = "https://pot.example";
const TENANT = "example-tenant";
const HOST_ID = "11111111-2222-4333-8444-555555555555";
const HOME_AGENT = "aaaaaaaa-0000-4000-8000-000000000001";
const TEAM_AGENT = "aaaaaaaa-0000-4000-8000-000000000002";
const MIN = 60_000;
const HOUR = 60 * MIN;
const WITHIN = 5 * MIN;
const LOOK = 4 * MIN;
const RESTART_WAIT = 30_000; // RestartSec= of the systemd unit

const bot = (name) => ({ id: `bot-${name.toLowerCase()}`, name, agent: "claude", paused: false });
// Allowed on the bot's page: mupot names no Orca bot. Allowed by this computer's link: it does.
const grantFor = (name, agentId, bound) => ({ agent_id: agentId, slug: name.toLowerCase(), name, runtime: "claude", ...(bound ? { orca_bot_id: `bot-${name.toLowerCase()}` } : {}) });

async function run({ home: withHome, events, serviceAt = 0, saved = false, grantedAtStart = false, onRequest = null, hours }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seatlink-allowed-"));
  const keyFile = path.join(dir, "host-key.jwk");
  const x = createHostKey(keyFile);
  const start = Date.now();
  let t = start;
  const world = { bots: [], granted: [], stopped: [] };
  if (withHome) {
    world.bots.push(bot("Alpha"));
    world.granted.push(grantFor("Alpha", HOME_AGENT));
  }
  if (grantedAtStart) world.granted.push(grantFor("Scratch", TEAM_AGENT));
  const seats = saved ? [seatFor({ name: "Scratch", bot_id: "bot-scratch", harness: "claude", agent_id: TEAM_AGENT }, new Set(), "h")] : [];
  const config = { mupot_api_url: API, mupot_tenant: TENANT, fleets: [{ name: "f", managed_by: MANAGED_BY, host: "h", host_key_file: keyFile, host_agent_id: HOST_ID, seats }] };

  const calls = { whoami: [], requests: [] };
  const door = approvalServer({ tenant: TENANT, publicOrigin: API, allowAddBots: true, registered: { [x]: HOST_ID }, clock: () => Math.floor(t / 1000) });
  const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const fetchImpl = async (url, init) => {
    if (String(url).endsWith("/whoami")) {
      calls.whoami.push(t);
      return json(200, { ok: true, agent_id: HOST_ID, tenant: TENANT, granted: world.granted, stopped: world.stopped });
    }
    calls.requests.push(t);
    onRequest?.(world);
    const decided = new Set([...world.granted, ...world.stopped].map((a) => a.orca_bot_id ?? `bot-${(a.slug ?? "scratch")}`));
    if (JSON.parse(init.body).bots.every((b) => decided.has(b.orca_bot_id))) return json(409, { error: "no_bots_to_add" });
    return door.fetchImpl(url, init);
  };
  const listBots = async () => ({ ok: true, bots: [...world.bots] });

  const queue = [...events].sort((a, b) => a[0] - b[0]);
  const happen = () => {
    while (queue.length && start + queue[0][0] <= t) queue.shift()[1](world);
  };

  let running = null; // { seats, states }
  let eligibleSince = null;
  let longest = 0;
  const granted = (agent) => world.granted.some((g) => g.agent_id === agent);
  const woken = () => Boolean(running?.seats.some((s) => s.bot_id === "bot-scratch" && running.states.get(s.mupot_agent_id) === "open"));
  const check = () => {
    // A permission that ends is said on the open stream.
    for (const [agent, state] of running?.states ?? []) if (state === "open" && !granted(agent)) running.states.set(agent, "refused:revoked:grant_revoked");
    const eligible = Boolean(running) && granted(TEAM_AGENT) && world.bots.some((b) => b.id === "bot-scratch" && !b.paused);
    if (eligible && !woken()) eligibleSince ??= t;
    else eligibleSince = null;
    if (eligibleSince !== null) longest = Math.max(longest, t - eligibleSince);
    assert.ok(longest <= WITHIN, `allowed and not woken for ${longest / MIN} min, at minute ${(t - start) / MIN}`);
  };
  const logs = [];
  const end = start + hours * HOUR;
  const pass = (ms) => {
    // Step through the events inside this sleep, so each one is seen at its own time.
    const until = t + ms;
    while (queue.length && start + queue[0][0] <= until) {
      t = Math.max(t, start + queue[0][0]);
      happen();
      check();
    }
    t = until;
    check();
  };
  pass(serviceAt);
  let restarts = 0;
  while (t < end) {
    const approvals = createApprovalCache({ now: () => t });
    const current = await resolveGrantedSeats({ config, host: "h", fetchImpl, listBots, approvals });
    const served = current.config.fleets[0].seats;
    running = { seats: served, states: new Map(served.map((s) => [s.mupot_agent_id, granted(s.mupot_agent_id) ? "open" : "refused:not_granted"])) };
    check();
    const ac = new AbortController();
    let again = false;
    await watchGrants({
      config, host: "h", current, fetchImpl, listBots, approvals, signal: ac.signal, now: () => t,
      log: (l) => logs.push(l), transports: () => running.states,
      onChange: async () => { again = true; },
      sleep: async (ms) => { pass(ms); if (t >= end) ac.abort(); },
    });
    if (!again) break;
    assert.ok(++restarts <= 4, "restarts without end");
    running = { seats: running.seats, states: running.states };
    pass(RESTART_WAIT);
  }
  assert.ok(t >= end, `the watch stopped at minute ${(t - start) / MIN}`);
  return {
    woken: woken(),
    whoami: calls.whoami.length,
    requests: calls.requests.length,
    whoamiAt: calls.whoami,
    requestsAt: calls.requests,
    lastHour: [...calls.whoami, ...calls.requests].filter((at) => at > end - HOUR).length,
    logs,
    restarts,
  };
}

const appears = (at) => [at, (w) => w.bots.push(bot("Scratch"))];
const allows = (at, bound = false) => [at, (w) => {
  w.stopped = w.stopped.filter((s) => s.agent_id !== TEAM_AGENT);
  w.granted.push(grantFor("Scratch", TEAM_AGENT, bound));
}];
// `named: false`: a mupot that does not say which Orca bot the ended agent had.
const ends = (at, { named = true } = {}) => [at, (w) => {
  w.granted = w.granted.filter((g) => g.agent_id !== TEAM_AGENT);
  w.stopped.push({ agent_id: TEAM_AGENT, stopped_at: "2026-01-01T00:00:00Z", ...(named ? { orca_bot_id: "bot-scratch" } : {}) });
}];

// how it was allowed → [when, the events, link requests when the bot was there first and the service ran]
const HOW = {
  "by this computer's link": { at: 7 * MIN, events: [allows(7 * MIN, true)], requests: 1, needsLink: true },
  "on the bot's page, a link open": { at: 7 * MIN, events: [allows(7 * MIN)], requests: 1 },
  "on the bot's page, after the link ran out": { at: 25 * HOUR, events: [allows(25 * HOUR)], requests: 2 },
  'on the bot\'s page, after a "no"': { at: 30 * MIN, events: [ends(7 * MIN), allows(30 * MIN)], requests: 1 },
};

const rows = [];
for (const home of [true, false]) {
  for (const first of ["bot", "permission"]) {
    for (const [how, h] of Object.entries(HOW)) {
      for (const again of [false, true]) {
        for (const service of ["before", "after"]) {
          if (h.needsLink && (first !== "bot" || service !== "before")) continue;
          const botAt = first === "bot" ? 0 : h.at + 8_000;
          const events = [appears(botAt), ...h.events, ...(again ? [ends(h.at + 20 * MIN), allows(h.at + 30 * MIN)] : [])];
          rows.push({
            name: `${home ? "beside a woken bot" : "the only bot"}; the ${first} first; allowed ${how}${again ? "; ended and allowed again" : ""}; service started ${service}`,
            args: { home, events, serviceAt: service === "before" ? 0 : h.at + MIN, hours: h.at / HOUR + 3 },
            requests: first === "bot" && service === "before" ? h.requests : 0,
          });
        }
      }
    }
  }
}
// Allowed from the start, ended, allowed again: with the seat in the file (connect saved it) and without.
for (const saved of [true, false]) {
  // The second gap lies between two looks: no look sees the bot off the list.
  for (const gap of [10 * MIN, MIN]) {
    rows.push({
      name: `beside a woken bot; allowed from the start, ${saved ? "seat in the file" : "found by name"}; ended, allowed again after ${gap / MIN} min`,
      args: { home: true, saved, grantedAtStart: true, events: [appears(0), ends(11 * MIN), allows(11 * MIN + gap)], hours: 3 },
      requests: 0,
    });
  }
}
// The order of events of the walk that failed: allowed on its page, the bot in Orca eight seconds later.
rows.push({ name: "the walk: allowed on its page, the bot in Orca 8 s later, the service running", args: { home: true, events: [allows(25_000), appears(33_000)], hours: 2 }, requests: 0 });

for (const row of rows) {
  test(row.name, async () => {
    const r = await run(row.args);
    assert.equal(r.woken, true);
    assert.equal(r.requests, row.requests, "link requests");
    // One whoami per look while a bot here waits, a few more around a link and a restart.
    assert.ok(r.whoami <= (row.args.hours * HOUR) / LOOK + 3 * (r.requests + r.restarts) + 2, `whoami ${r.whoami}`);
    assert.equal(r.lastHour, 0, "no call once every bot here is woken");
    assert.equal(new Set(r.logs).size, r.logs.length, `said twice:\n${r.logs.join("\n")}`);
  });
}

test("an ended bot is not asked for, also when mupot does not say which Orca bot it was", async () => {
  const r = await run({ home: true, grantedAtStart: true, events: [appears(0), ends(11 * MIN, { named: false })], hours: 3 });
  assert.equal(r.requests, 0);
  assert.equal(r.restarts, 0);
});

test('allowed between the look and the request: after "no bots to add", whoami at once and the bot starts', async () => {
  let done = false;
  const onRequest = (w) => {
    if (done) return;
    done = true;
    allows(0)[1](w);
  };
  const r = await run({ home: true, events: [appears(8 * MIN)], onRequest, hours: 2 });
  assert.equal(r.woken, true);
  assert.equal(r.requests, 1);
  assert.equal(r.whoamiAt.filter((at) => at === r.requestsAt[0]).length >= 2, true, "a second whoami in the same round");
  assert.equal(r.restarts, 1);
});

test("a computer with ten bots, three of them not in mupot: one whoami per four minutes, one link a day", async () => {
  const names = Array.from({ length: 10 }, (_, i) => `Bot${i}`);
  const events = [[0, (w) => {
    w.bots.push(...names.map(bot), bot("Scratch"));
    w.granted.push(...names.slice(0, 6).map((n, i) => grantFor(n, `bbbbbbbb-0000-4000-8000-00000000000${i}`, true)));
  }], allows(0)];
  const r = await run({ home: false, events, hours: 24 });
  assert.ok(r.whoami >= 355 && r.whoami <= 372, `whoami ${r.whoami}`);
  assert.equal(r.requests, 1);
});
