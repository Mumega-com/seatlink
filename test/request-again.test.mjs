// A request for more bots that has run out is asked again: once per life of a request (24 hours),
// and never for a bot that is stopped, paused or switched off. Simulated time, fake mupot and Orca.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHostKey } from "../lib/setup/hostkey.mjs";
import { DISCOVERY_INTERVAL_MS, resolveGrantedSeats, watchGrants } from "../lib/grant-watch.mjs";
import { watchGrantReload } from "../lib/grant-reload.mjs";
import { createApprovalCache } from "../lib/approval-link.mjs";
import { MANAGED_BY } from "../lib/grant-seats.mjs";
import { approvalServer } from "./fixtures/approval-server.mjs";

const API = "https://pot.example";
const TENANT = "example-tenant";
const HOST_ID = "11111111-2222-4333-8444-555555555555";
const AGENT = "aaaaaaaa-0000-4000-8000-000000000001";
const HOUR = 3_600_000;

const bot = (name) => ({ id: `bot-${name.toLowerCase()}`, name, agent: "claude", paused: false });
const ALPHA = { agent_id: AGENT, slug: "alpha", name: "Alpha", runtime: "claude", orca_bot_id: "bot-alpha" };

// `tick(hours, world, sleptMs)` runs after each sleep. Stops after `hours` of simulated time.
async function watch({ names = ["Alpha", "Scratch"], grants = [ALPHA], seats = [], hours, tick = () => {}, server = {}, approvals = false }) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "seatlink-again-"));
  const keyFile = path.join(home, "host-key.jwk");
  const x = createHostKey(keyFile);
  const start = Date.now();
  let t = start;
  const srv = approvalServer({ tenant: TENANT, publicOrigin: API, allowAddBots: true, registered: { [x]: HOST_ID }, clock: () => Math.floor(t / 1000), ...server });
  for (const g of grants) srv.whoami.grant(HOST_ID, g);
  const config = { mupot_api_url: API, mupot_tenant: TENANT, fleets: [{ name: "f", managed_by: MANAGED_BY, host: "h", host_key_file: keyFile, host_agent_id: HOST_ID, seats }] };
  const world = { bots: names.map(bot), stop: (s) => srv.whoami.stop(HOST_ID, s) };
  const listBots = async () => ({ ok: true, bots: world.bots });
  const current = await resolveGrantedSeats({ config, host: "h", fetchImpl: srv.fetchImpl, listBots });
  const ac = new AbortController();
  const asked = [];
  const fetchImpl = async (url, init) => {
    if (String(url).endsWith("/approval-request")) asked.push({ hour: (t - start) / HOUR, bots: JSON.parse(init.body).bots.map((b) => b.name) });
    return srv.fetchImpl(url, init);
  };
  await watchGrants({
    config, host: "h", current, fetchImpl, listBots, signal: ac.signal, now: () => t, log: () => {}, onChange: async () => {},
    ...(approvals ? { approvals: createApprovalCache({ now: () => t }) } : {}),
    sleep: async (ms) => { t += ms; tick((t - start) / HOUR, world, ms); if (t - start >= hours * HOUR) ac.abort(); },
  });
  return asked;
}

const onceADay = (asked, n) => {
  assert.equal(asked.length, n, JSON.stringify(asked));
  asked.slice(1).forEach((a, i) => assert.ok(a.hour - asked[i].hour >= 24 && a.hour - asked[i].hour < 25, JSON.stringify(asked)));
};

test("two requests that run out one after the other are each asked again, and no sooner", async () => {
  const asked = await watch({ hours: 60 });
  onceADay(asked, 3);
  assert.ok(asked.every((a) => a.bots.join() === "Scratch"));
});

test("with the approval cache of the running service, the same", async () => {
  onceADay(await watch({ hours: 60, approvals: true }), 3);
});

test("a bot stopped in mupot after a request ran out, before the next one, is not asked again", async () => {
  let stopped = false;
  const asked = await watch({ hours: 60, tick: (hour, w, slept) => {
    // The 5 minute local look that follows the run-out: whoami has not been asked since.
    if (!stopped && hour >= 24 && slept === DISCOVERY_INTERVAL_MS) { stopped = true; w.stop({ agent_id: "aaaaaaaa-0000-4000-8000-000000000002", stopped_at: "2026-01-01T00:00:00Z", orca_bot_id: "bot-scratch" }); }
  } });
  assert.equal(asked.length, 1, JSON.stringify(asked));
});

test("a bot paused after it was asked for is not asked again", async () => {
  const asked = await watch({ hours: 60, tick: (hour, w) => { if (hour >= 1) w.bots = [bot("Alpha"), { ...bot("Scratch"), paused: true }]; } });
  assert.equal(asked.length, 1, JSON.stringify(asked));
});

test("a bot switched off in the config is never asked for, also after 24 hours", async () => {
  const off = { seat: "off", mupot_agent_id: "aaaaaaaa-0000-4000-8000-000000000009", bot_id: "bot-off", bot_name: "Off", enabled: false };
  const asked = await watch({ names: ["Alpha", "Off", "Scratch"], seats: [off], hours: 30 });
  assert.equal(asked.length, 2, JSON.stringify(asked));
  assert.ok(asked.every((a) => a.bots.join() === "Scratch"));
});

test("a request that arrives already run out is not asked again for 24 hours", async () => {
  onceADay(await watch({ hours: 30, server: { expiresInSec: -60 } }), 2);
});

test("an approved computer with no bot asks for the bots it started with at once, and again when the request has run out", async () => {
  const asked = await watch({ names: ["Scratch"], grants: [], hours: 30 });
  assert.equal(asked.length, 2, JSON.stringify(asked));
  assert.ok(asked[0].hour < 1);
  assert.ok(asked[1].hour >= 24 && asked[1].hour < 25);
});

test("while waiting for the first bot, a second new bot keeps the first one in the one open request", async () => {
  const asked = await watch({ names: ["Old"], grants: [], hours: 3, tick: (hour, w) => {
    w.bots = [bot("Old"), ...(hour >= 0.5 ? [bot("Beta")] : []), ...(hour >= 1 ? [bot("Gamma")] : [])];
  } });
  assert.deepEqual(asked.map((a) => a.bots), [["Old"], ["Beta", "Old"], ["Beta", "Gamma", "Old"]]);
});

test("more than 16 bots: after a request runs out, the ones never asked go first", async () => {
  const names = Array.from({ length: 20 }, (_, i) => `Bot${String(i).padStart(2, "0")}`);
  const asked = await watch({ names: ["Alpha", ...names], hours: 30, tick: () => {} });
  assert.equal(asked[0].bots.length, 16);
  const second = asked[1];
  assert.ok(second.hour < 1 || second.hour >= 24, JSON.stringify(second));
  const all = new Set(asked.flatMap((a) => a.bots));
  assert.equal(all.size, 20, JSON.stringify(asked));
});

test("grant_reload: a request that has run out is asked again after 24 hours, not before", async () => {
  const start = Date.now();
  let t = start;
  const ac = new AbortController();
  const asked = [];
  const res = { state: "approved", bots: { ok: true, bots: [bot("Scratch")] }, granted: [], stopped: [] };
  await watchGrantReload({
    fileConfig: { fleets: [{ name: "f", managed_by: MANAGED_BY, host: "h", seats: [] }] }, host: "h",
    resolve: async () => res, service: { servedAgents: () => new Map(), reloadSeats: async () => ({ added: [], removed: [] }) },
    log: () => {}, signal: ac.signal, now: () => t,
    askDoor: async () => { asked.push({ hour: (t - start) / HOUR }); return { ok: true, url: `${API}/x`, expiresAt: t + 24 * HOUR }; },
    sleep: async (ms) => { t += ms; if (t - start >= 60 * HOUR) ac.abort(); },
  });
  onceADay(asked, 3);
});

test("more than 16 bots and none approved: nothing is asked or said again while no further bot fits", async () => {
  const names = Array.from({ length: 20 }, (_, i) => `Bot${String(i).padStart(2, "0")}`);
  const asked = await watch({ names, grants: [], hours: 3 });
  assert.equal(asked.length, 1, JSON.stringify(asked));
});
