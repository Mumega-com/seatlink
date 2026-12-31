// One computer against a fake mupot, a fake Orca and a fake clock: a config file, `seatlink connect`,
// and the running service's grant loop, restarted the way systemd restarts it. No network.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { main as cliMain } from "../../lib/setup/cli.mjs";
import { makeTestIo } from "../../lib/setup/io.mjs";
import { createHostKey, publicKeyX } from "../../lib/setup/hostkey.mjs";
import { MANAGED_BY } from "../../lib/grant-seats.mjs";
import { resolveGrantedSeats, watchGrants } from "../../lib/grant-watch.mjs";
import { createApprovalCache } from "../../lib/approval-link.mjs";
import { approvalServer } from "./approval-server.mjs";
export const API = "https://pot.example", TENANT = "example-tenant", HOST_ID = "11111111-2222-4333-8444-555555555555", MIN = 60_000, HOUR = 3_600_000;
export const aid = (n) => `aaaaaaaa-0000-4000-8000-${String(n).padStart(12, "0")}`;
export const bot = (name, o = {}) => ({ id: `bot-${name.toLowerCase()}`, name, agent: "claude", paused: false, ...o });
// unbound: as today's production mupot (no orca_bot_id)
export const grant = (name, n, o = {}) => ({ agent_id: aid(n), slug: name.toLowerCase(), name, runtime: "claude-code", orca_bot_id: null, ...o });
export const seat = (name, n, o = {}) => ({ seat: name.toLowerCase(), harness: "claude", mupot_agent_id: aid(n), delivery_kind: "bot", bot_id: `bot-${name.toLowerCase()}`, bot_name: name, bot_mail_type: "handoff", inbox_mode: "attached", enabled: true, ...o });
const cfgFile = (h) => path.join(h, ".config/orca-seatlink/fleets.json");
const keyFile = (h) => path.join(h, ".config/orca-seatlink/host-key.jwk");
export function fakeRun(w) {
  let installed = false;
  const calls = [];
  const ok = (stdout = "") => ({ ok: true, code: 0, stdout, stderr: "" });
  const run = async (cmd, args) => {
    calls.push([cmd, ...args].join(" "));
    if (args.at(-1) === "--help") return ok("Usage: orca bot list [--json]");
    if (args[0] === "bot") return ok(JSON.stringify({ ok: true, result: { bots: w.bots } }));
    if (cmd === "pgrep") return { ok: false, code: 1, stdout: "", stderr: "" };
    if (cmd === "systemctl") {
      if (args.includes("enable") || args.includes("restart")) installed = true;
      if (args.includes("LoadState")) return ok(installed ? "loaded\n" : "not-found\n");
      if (args.includes("is-active")) return installed ? ok("active\n") : { ok: false, code: 3, stdout: "inactive\n", stderr: "" };
      if (args.includes("is-enabled")) return installed ? ok("enabled\n") : { ok: false, code: 1, stdout: "disabled\n", stderr: "" };
      if (args.includes("MainPID")) return ok("4242\n");
    }
    return ok(cmd === "loginctl" ? "yes\n" : "");
  };
  run.calls = calls;
  return run;
}
export function world({ bots, granted, stopped = [], fleets, extra = {}, server = {}, enrolled = true, realFilter = false }) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "seatlink-computer-"));
  fs.mkdirSync(path.dirname(keyFile(home)), { recursive: true });
  createHostKey(keyFile(home));
  const x = publicKeyX(keyFile(home));
  const clock = { t: Date.now(), start: Date.now() };
  const srv = approvalServer({ tenant: TENANT, publicOrigin: API, allowAddBots: true, clock: () => Math.floor(clock.t / 1000), ...server });
  const g = granted ?? [], st = [...stopped];
  // whoami with mutable lists
  const w = { home, x, clock, srv, bots, granted: g, stopped: st, asked: [], who: 0, enrolled, linkBots: new Map(), refusals: {}, sent: [] };
  w.fetchImpl = async (url, init) => {
    const u = String(url);
    if (u.endsWith("/whoami")) {
      w.who++;
      if (w.whoamiAnswer) { const a = w.whoamiAnswer(); if (a) return a; }
      const j = w.enrolled ? { ok: true, agent_id: HOST_ID, tenant: TENANT, granted: w.granted, stopped: w.stopped } : { error: "not_enrolled" };
      return new Response(JSON.stringify(j), { status: w.enrolled ? 200 : 404, headers: { "content-type": "application/json" } });
    }
    // `refusals`: agent id → the reason mupot's ticket gives for not serving it to this computer.
    if (u.endsWith("/ticket")) {
      if (w.ticketDown) return new Response(JSON.stringify({ error: "unavailable" }), { status: 503, headers: { "content-type": "application/json" } });
      const { agents } = JSON.parse(init.body);
      const refused = agents.filter((a) => w.refusals[a]).map((a) => ({ agent: a, reason: w.refusals[a] }));
      return new Response(JSON.stringify({ ok: true, ticket: "t", agents: agents.filter((a) => !w.refusals[a]), refused }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (u.endsWith("/approval-request")) {
      const b = JSON.parse(init.body);
      const rec = { hour: +((clock.t - clock.start) / HOUR).toFixed(3), v: b.sig_version ?? 1, bots: b.bots.map((q) => q.name) };
      w.asked.push(rec);
      w.sent.push(b.bots);
      if (realFilter && w.enrolled && !(b.sig_version && server.v1Only)) {
        // mupot filterAddBots: a requested bot already granted / stopped by name is dropped; none left: 409
        const names = new Set([...w.granted, ...w.stopped.map((s) => s._agent)].filter(Boolean).flatMap((a) => [a.name.toLowerCase(), a.slug]));
        const left = b.bots.filter((q) => !names.has(q.name.toLowerCase()));
        if (!left.length) { rec.answer = "409 no_bots_to_add"; return new Response(JSON.stringify({ error: "no_bots_to_add", detail: "filtered" }), { status: 409, headers: { "content-type": "application/json" } }); }
      }
      const res = await srv.fetchImpl(url, init);
      const jb = await res.clone().json();
      rec.answer = `${res.status} ${jb.error ?? (jb.created ? "created " : "same ") + jb.request_id.slice(-2)}`;
      if (jb.ok) { rec.url = jb.url; w.openUrl = jb.url; w.linkBots.set(jb.url, rec.bots); }
      return res;
    }
    throw new Error("unexpected " + u);
  };
  if (enrolled) srv.register(x, HOST_ID);
  w.approveComputer = () => { w.enrolled = true; srv.register(x, HOST_ID); };
  w.keyFile = keyFile(home);
  w.managed = (seats, o = {}) => ({ name: "f", managed_by: MANAGED_BY, host: "example-host", host_agent_id: HOST_ID, host_key_file: keyFile(home), mode: "live", transport: "channel", auth_mode: "oauth-harness", seats, ...o });
  if (fleets) fs.writeFileSync(cfgFile(home), JSON.stringify({ config_version: 1, serve: "headless", serve_lock: true, mupot_api_url: API, mupot_tenant: TENANT, ...extra, fleets: fleets(w) }, null, 1));
  w.config = () => (fs.existsSync(cfgFile(home)) ? JSON.parse(fs.readFileSync(cfgFile(home), "utf8")) : null);
  w.writeConfig = (c) => fs.writeFileSync(cfgFile(home), JSON.stringify(c));
  w.woken = (host = "example-host") => (w.config()?.fleets ?? []).filter((f) => !f.host || f.host === host).flatMap((f) => f.seats.filter((s) => s.enabled !== false).map((s) => `${s.bot_name ?? s.bot_id}<-${s.mupot_agent_id.slice(-2)}`));
  w.connect = async ({ args = [], interactive = false, tick = () => {}, deps = {} } = {}) => {
    const io = makeTestIo(); io.interactive = interactive;
    const run = fakeRun(w);
    let polls = 0;
    const code = await cliMain(["connect", "--url", API, "--tenant", TENANT, "--no-open", ...args], {
      io, home, env: { HOME: home }, siblingConfig: "/nonexistent/computer/fleets.json", platform: "linux", uid: process.getuid(), hostName: "example-host", orcaCli: "/usr/bin/orca", node: "/usr/bin/node", nodeVersion: "v22.14.0",
      pluginDir: path.join(import.meta.dirname, "../.."), stateDir: path.join(home, "state"), run, fetchImpl: w.fetchImpl, now: () => clock.t,
      sleep: async (ms) => { clock.t += ms; await tick(++polls, w, ms); }, ...deps,
    });
    return { code, text: io.text(), out: io.out, polls, installed: run.calls.some((c) => c.includes("enable mupot-seatlink")) };
  };
  // The running service's grant loop, restarted on change like systemd does. cb(hour, w, ms) after each sleep.
  w.service = async ({ hours, tick = () => {}, maxRestarts = 50, restartEveryHours = null }) => {
    const res = { logs: [], restarts: [], current: null, sleeps: 0 };
    const end = clock.t + hours * HOUR;
    let nextBoot = restartEveryHours ? clock.t + restartEveryHours * HOUR : Infinity;
    const listBots = async () => (w.orcaDown ? { ok: false, reason: "orca_unreachable" } : { ok: true, bots: w.bots });
    while (clock.t < end && res.restarts.length < maxRestarts) {
      const config = w.config();
      const deps = { config, host: "example-host", fetchImpl: w.fetchImpl, listBots, approvals: createApprovalCache({ now: () => clock.t }) };
      const current = await resolveGrantedSeats(deps);
      res.current = current;
      const ac = new AbortController();
      let changed = null;
      // What the running service's channel says of each agent it was refused, or `w.transports`.
      const transports = w.transports ?? (() => new Map(Object.entries(w.refusals).map(([agent, why]) => [agent, `refused:${why}`])));
      await watchGrants({ ...deps, current, transports, signal: ac.signal, now: () => clock.t, log: (l) => res.logs.push(l), onChange: async (r) => { changed = r; res.restarts.push({ hour: +((clock.t - clock.start) / HOUR).toFixed(2), added: r.added, listed: r.botsListed }); },
        sleep: async (ms) => { clock.t += ms; res.sleeps++; await tick((clock.t - clock.start) / HOUR, w, ms); if (clock.t >= end || clock.t >= nextBoot) ac.abort(); } });
      if (changed) { clock.t += 30_000; continue; }
      if (clock.t >= nextBoot) { nextBoot += restartEveryHours * HOUR; continue; }
      break;
    }
    res.served = (res.current.config.fleets.find((f) => f.managed_by === MANAGED_BY)?.seats ?? []).filter((s) => s.enabled !== false).map((s) => s.bot_name);
    return res;
  };
  return w;
}
