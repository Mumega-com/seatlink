// Every field of a seat and of a fleet is optional to the config check, and mupot may leave out a
// field of an agent. Each is taken away, set to null and set to "": nothing throws, the granted bot
// stays woken, and nothing more is asked for, unless the field says which bot or agent it is.
import test from "node:test";
import assert from "node:assert/strict";
import { aid, bot, grant, seat, world, HOST_ID } from "./fixtures/computer.mjs";
import { unansweredSeats, unwokenSeats } from "../lib/grant-seats.mjs";
import { discoverableBots } from "../lib/grant-watch.mjs";
import { unwokenBots } from "../lib/grant-reload.mjs";
import { seatsRefused, unapprovedLocalBots } from "../lib/setup/connect.mjs";

const HOST = "example-host";
const BOTS = ["Alpha", "Beta", "Gamma", "Delta", "Epsilon"].map((n) => bot(n));
// Alpha: granted, with a seat. Beta: a seat mupot refuses. Gamma: a seat that only watches.
// Delta: granted, no seat yet, no Orca id. Epsilon: stopped.
const computer = () => {
  const w = world({
    bots: BOTS,
    granted: [grant("Alpha", 1, { orca_bot_id: "bot-alpha" }), grant("Delta", 4)],
    stopped: [{ agent_id: aid(5), stopped_at: "2026-01-01T00:00:00Z", orca_bot_id: "bot-epsilon" }],
    fleets: (w) => [w.managed([seat("Alpha", 1), seat("Beta", 2)]), { ...w.managed([seat("Gamma", 3)]), name: "watching", managed_by: undefined, mode: "observe" }],
  });
  w.refusals = { [aid(2)]: "not_granted" };
  return w;
};

const SEAT_FIELDS = ["seat", "harness", "mupot_agent_id", "delivery_kind", "bot_id", "bot_name", "bot_mail_type", "inbox_mode", "enabled"];
const FLEET_FIELDS = ["name", "managed_by", "host", "host_agent_id", "host_key_file", "mode", "transport", "auth_mode", "stopped_seats", "seats"];
const AGENT_FIELDS = ["name", "slug", "orca_bot_id", "runtime"];
const AWAY = [["absent", (o, k) => delete o[k]], ["null", (o, k) => (o[k] = null)], ['""', (o, k) => (o[k] = "")]];

const rows = [{ what: "everything in place", field: null, apply: () => {} }];
for (const [how, take] of AWAY) {
  for (const [i, who] of [[0, "the granted seat"], [1, "the refused seat"]]) for (const k of SEAT_FIELDS) rows.push({ what: `${who}: ${k} ${how}`, field: k, who, apply: (w, c) => take(c.fleets[0].seats[i], k) });
  for (const k of SEAT_FIELDS) rows.push({ what: `the watching seat: ${k} ${how}`, field: k, who: "the watching seat", apply: (w, c) => take(c.fleets[1].seats[0], k) });
  for (const [i, who] of [[0, "the managed fleet"], [1, "the watching fleet"]]) for (const k of FLEET_FIELDS) rows.push({ what: `${who}: ${k} ${how}`, field: k, who, apply: (w, c) => take(c.fleets[i], k) });
  for (const k of AGENT_FIELDS) {
    rows.push({ what: `a granted agent with a seat: ${k} ${how}`, field: k, who: "agent", apply: (w) => take(w.granted[0], k) });
    rows.push({ what: `a granted agent without a seat: ${k} ${how}`, field: k, who: "agent", apply: (w) => take(w.granted[1], k) });
    rows.push({ what: `a stopped agent: ${k} ${how}`, field: k, who: "agent", apply: (w) => take(w.stopped[0], k) });
  }
}

// The only rows that may differ, and why:
// a seat without its agent id is nobody's, so the running service wakes nothing for it;
const seatOfNoAgent = (r) => r.who === "the granted seat" && r.field === "mupot_agent_id";
// an agent's orca_bot_id says which bot it is: without it a stopped bot is not known any more, and ""
// is an id mupot got wrong, which is not replaced by a match by name.
const saysWhichBot = (r) => r.who === "agent" && r.field === "orca_bot_id";

const agentsOf = (seats) => seats.map((s) => s.mupot_agent_id);
function direct(w) {
  const config = w.config();
  const { granted, stopped } = w;
  const all = config.fleets.flatMap((f) => f.seats || []);
  const refused = [aid(2)];
  const listed = { ok: true, bots: w.bots };
  const lookup = { ok: true, hostAgentId: HOST_ID, granted, stopped };
  const refusals = new Map(refused.map((a) => [a, "not_granted"]));
  const unwoken = unwokenSeats(config, { host: HOST, granted, stopped, refused });
  unansweredSeats(config, { host: HOST, states: new Map(all.map((s) => [s.mupot_agent_id, "connecting"])) });
  seatsRefused(config, { host: HOST, lookup, refusals }, "not_granted");
  discoverableBots({ config, host: HOST, bots: listed, granted, stopped, unwoken });
  const served = new Map(config.fleets.flatMap((f) => (f.seats || []).map((s) => [s.mupot_agent_id, { name: s.seat, fleet: f.name, spec: s, transport: s.mupot_agent_id === aid(2) ? "refused:not_granted" : "open" }])));
  unwokenBots({ fileConfig: config, host: HOST, bots: listed, served, granted, stopped });
  unapprovedLocalBots({ lookup, listedBots: w.bots, oldConfig: config, host: HOST, refusals });
  return agentsOf(unwoken);
}

const wakesAlpha = (config) => (config?.fleets ?? []).filter((f) => !f.host || f.host === HOST).flatMap((f) => f.seats || []).some((s) => s.enabled !== false && s.mupot_agent_id === aid(1) && (s.bot_id === "bot-alpha" || s.bot_name === "Alpha"));
const askedNames = (w) => [...new Set(w.asked.flatMap((r) => r.bots))].sort();

async function run(row) {
  const bad = [];
  const attempt = async (name, fn) => {
    try {
      await fn();
    } catch (e) {
      bad.push(`${name} threw ${e.constructor.name}: ${e.message}`);
    }
  };
  const fresh = () => {
    const w = computer();
    const c = w.config();
    row.apply(w, c);
    w.writeConfig(c);
    return w;
  };
  const out = { bad, service: [], connect: [] };
  await attempt("the functions", () => direct(fresh()));
  await attempt("the service", async () => {
    const w = fresh();
    const res = await w.service({ hours: 0.2 });
    for (const l of res.logs) if (/this round failed/.test(l)) bad.push(`the service: ${l}`);
    out.service = askedNames(w);
    if (!seatOfNoAgent(row) && !wakesAlpha(res.current.config)) bad.push("the service does not wake Alpha");
  });
  await attempt("connect", async () => {
    const w = fresh();
    const r = await w.connect();
    out.connect = askedNames(w);
    {
      if (r.code !== 0) bad.push(`connect exit ${r.code}: ${r.text.split("\n").filter((l) => /✗|rror/.test(l)).join(" | ")}`);
      else if (!wakesAlpha(w.config())) bad.push("connect does not leave Alpha woken");
    }
  });
  return out;
}

test("a seat, fleet or agent field that is missing, null or empty stops nothing", async () => {
  const base = await run(rows[0]);
  assert.deepEqual(base.bad, []);
  assert.ok(base.service.includes("Beta") && base.connect.includes("Beta"), JSON.stringify(base));
  const failures = [];
  for (const row of rows.slice(1)) {
    const got = await run(row);
    for (const k of ["service", "connect"]) {
      const more = got[k].filter((n) => !base[k].includes(n));
      if (more.length && !saysWhichBot(row)) got.bad.push(`${k} also asks for ${more.join(", ")}`);
    }
    if (got.bad.length) failures.push(`${row.what}: ${[...new Set(got.bad)].join("; ")}`);
  }
  assert.equal(failures.length, 0, `${failures.length} of ${rows.length} rows:\n${failures.join("\n")}`);
});
