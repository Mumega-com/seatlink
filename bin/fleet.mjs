#!/usr/bin/env node
// fleet — launch and inspect Mupot seat fleets in Orca (companion to the mupot-seatlink plugin).
//
//   bin/fleet list                                  fleets and seats in fleets.json
//   bin/fleet weld   <fleet>                        read-only: does each token bind to its UUID?
//   bin/fleet up     <fleet> [--seat S]... [--resume] [--dry-run]
//                                                   open each seat as an Orca terminal in the
//                                                   fleet workspace and record it in registry.json
//   bin/fleet status <fleet>                        registry vs live Orca terminals + agent state
//   bin/fleet adopt  <fleet> --seat S --terminal <handle> [--force] [--dry-run]
//                                                   bind an EXISTING Orca terminal to a seat
//                                                   (attribution from `orca terminal show`)
//
// `up` starts each seat FRESH in its repository checkout (`cwd`) by default, so a project agent
// bootstraps from what the repo says today, not from an old conversation. Resuming the seat's
// recorded Herdr-era harness session is an explicit opt-in: --resume. It never prints a token:
// tokens are read by path for the weld probe and reach the harness only through its own config.

import { loadConfig, thisHost, REGISTRY_FILE } from "../lib/state.mjs";
import { makeOrca } from "../lib/orca.mjs";
import { makeRegistry, paneKeyOf } from "../lib/registry.mjs";
import { probeWeld } from "../lib/mupot.mjs";
import { adoptTerminal } from "../lib/adopt.mjs";
import { seatAuth } from "../lib/auth.mjs";

import { seatCommand } from "../lib/harness.mjs";

const argv = process.argv.slice(2);
const [cmd, fleetName] = argv;
const flag = (f) => argv.includes(f);
const multi = (f) => argv.flatMap((a, i) => (a === f ? [argv[i + 1]] : []));

const config = loadConfig();
const api = config.mupot_api_url || "https://mupot.mumega.com";
const orca = makeOrca();
const registry = makeRegistry({ orca });

function getFleet(name) {
  const f = config.fleets.find((x) => x.name === name);
  if (!f) throw new Error(`unknown fleet ${name}; see: bin/fleet list`);
  if (f.host && f.host !== thisHost()) throw new Error(`fleet ${name} lives on ${f.host}, this is ${thisHost()}`);
  return f;
}

async function findWorkspace(fleet, { create, dryRun }) {
  const match = (wts) => wts.find((w) => w.path === fleet.workspace && (w.hostId ?? "local") === "local");
  let wt = match(await orca.listWorktrees());
  if (wt || !create) return wt || null;
  if (dryRun) {
    console.log(`  would register ${fleet.workspace} as an Orca project`);
    return null;
  }
  await orca.addRepo(fleet.workspace);
  wt = match(await orca.listWorktrees());
  if (!wt) throw new Error(`registered ${fleet.workspace} but Orca lists no worktree for it`);
  return wt;
}

async function liveTerminal(entry) {
  if (!entry) return null;
  const terms = await orca.listTerminals(entry.worktreeId).catch(() => []);
  return terms.find((t) => t.tabId === entry.tabId && t.leafId === entry.leafId) || null;
}

async function cmdList() {
  for (const f of config.fleets) {
    console.log(`${f.name}  host=${f.host}  mode=${f.mode || "observe"}  workspace=${f.workspace}`);
    for (const s of f.seats) console.log(`  ${s.seat.padEnd(16)} ${s.harness.padEnd(9)} ${s.mupot_agent_id.slice(0, 8)}  ${s.cwd}`);
  }
}

async function cmdWeld(fleet) {
  let bad = 0;
  for (const s of fleet.seats) {
    const auth = seatAuth(s, fleet);
    if (auth.error) {
      bad++;
      console.log(`  ✗ ${s.seat.padEnd(16)} ${auth.error}`);
      continue;
    }
    if (auth.mode === "oauth-harness") {
      console.log(`  - ${s.seat.padEnd(16)} harness OAuth is private; verify boot_context inside the seat. Wake grant is checked when the plugin subscribes (status: grant).`);
      continue;
    }
    if (fleet.transport === "channel" && !s.mupot_token_file) {
      // No seat token to probe: this seat's authority is the Mupot grant to the fleet's host
      // identity, checked by the server on every ticket and every hint.
      console.log(`  - ${s.seat.padEnd(16)} grant (channel seat, host ${fleet.host_agent_id ?? "unset"}; no seat token)`);
      continue;
    }
    const w = await probeWeld({ ...s, auth_mode: auth.mode }, api);
    if (!w.ok) bad++;
    console.log(`  ${w.ok ? "✓" : "✗"} ${s.seat.padEnd(16)} ${w.reason}${w.bound && !w.ok ? ` (token binds ${w.bound.slice(0, 8)})` : ""}`);
  }
  return bad ? 1 : 0;
}

// Seats delivered by Orca mail (an Orca bot, or a chat session) have no terminal to launch or adopt.
const isMailSeat = (s) => s?.delivery_kind === "bot" || s?.delivery_kind === "mail";
const mailTo = (s) => (s.delivery_kind === "mail" ? s.mail_to : `bot:${s.bot_id}`);

async function cmdUp(fleet) {
  const dryRun = flag("--dry-run");
  const resume = flag("--resume");
  if (resume && flag("--fresh")) throw new Error("--resume and --fresh contradict each other (fresh is the default)");
  const only = new Set(multi("--seat"));
  // A fleet of only Orca bot seats has nothing to launch, so its workspace is never registered.
  const launchable = fleet.seats.filter((s) => (!only.size || only.has(s.seat)) && !isMailSeat(s));
  const wt = launchable.length ? await findWorkspace(fleet, { create: true, dryRun }) : null;
  let failed = 0;
  for (const spec of fleet.seats) {
    if (only.size && !only.has(spec.seat)) continue;
    if (isMailSeat(spec)) {
      console.log(`  = ${spec.seat.padEnd(16)} nothing to launch (seatlink mails ${mailTo(spec)})`);
      continue;
    }
    const existing = await liveTerminal(registry.lookup(spec.seat));
    if (existing) {
      console.log(`  = ${spec.seat.padEnd(16)} already up (${existing.handle})`);
      continue;
    }
    const auth = seatAuth(spec, fleet);
    const weld = auth.error ? { ok: false, reason: auth.error }
      : auth.mode === "oauth-harness" ? { ok: true }
      : await probeWeld({ ...spec, auth_mode: auth.mode }, api);
    if (!weld.ok) {
      failed++;
      console.log(`  ✗ ${spec.seat.padEnd(16)} weld ${weld.reason} — not launched`);
      continue;
    }
    const command = seatCommand(spec, { resume });
    if (auth.mode === "oauth-harness") console.log(`  - ${spec.seat}: verify the harness's OAuth agent binding with boot_context after launch; no plugin credential is passed`);
    if (dryRun || !wt) {
      console.log(`  ~ ${spec.seat.padEnd(16)} would run: ${command}`);
      continue;
    }
    const created = await orca.createTerminal({ worktreeId: wt.id, title: spec.seat, command });
    const handle = created.terminal?.handle || created.handle;
    const t = await orca.showTerminal(handle);
    registry.set(spec.seat, {
      fleet: fleet.name,
      worktreeId: wt.id,
      handle,
      tabId: t.tabId,
      leafId: t.leafId,
      harness: spec.harness,
      launchedAt: new Date().toISOString(),
    });
    console.log(`  + ${spec.seat.padEnd(16)} ${handle}  (${resume && spec.session ? "resumed" : "fresh"})`);
  }
  if (!dryRun) console.log(`registry: ${REGISTRY_FILE}`);
  return failed ? 1 : 0;
}

async function cmdAdopt(fleet) {
  const [seat] = multi("--seat");
  const [handle] = multi("--terminal");
  if (!seat || !handle) throw new Error("adopt needs --seat <seat> --terminal <handle>");
  if (isMailSeat(fleet.seats.find((s) => s.seat === seat))) throw new Error(`${seat} is delivered by Orca mail; it has no terminal to adopt`);
  if (flag("--dry-run")) {
    const t = await orca.showTerminal(handle);
    console.log(`  ~ would bind ${seat} -> ${t.handle || handle} (worktree ${t.worktreeId}, pane ${t.tabId}:${t.leafId})`);
    return 0;
  }
  const r = await adoptTerminal({ registry, orca, fleet, seat, handle, host: thisHost(), force: flag("--force") });
  if (!r.ok) {
    console.log(`  ✗ ${seat}: ${r.reason}${r.other ? ` (${r.other})` : ""}${r.current ? ` (${r.current}; --force to replace)` : ""}`);
    return 1;
  }
  console.log(`  + ${seat} -> ${r.entry.handle}${r.replaced ? ` (replaced ${r.replaced})` : ""}`);
  console.log(`registry: ${REGISTRY_FILE}`);
  return 0;
}

async function cmdStatus(fleet) {
  const ps = await orca.worktreePs().catch(() => []);
  const stateByPane = new Map(ps.flatMap((w) => (w.agents || []).map((a) => [a.paneKey, a.state])));
  for (const spec of fleet.seats) {
    if (isMailSeat(spec)) {
      console.log(`  - ${spec.seat.padEnd(16)} mail to ${mailTo(spec)} (no terminal; see the plugin status command)`);
      continue;
    }
    const entry = registry.lookup(spec.seat);
    const t = await liveTerminal(entry);
    const state = entry ? stateByPane.get(paneKeyOf(entry)) ?? "-" : "-";
    const where = !entry ? "not launched" : t ? `${t.handle} agent=${t.agentIdentity ?? "?"} state=${state}` : "registered, terminal gone";
    console.log(`  ${t ? "✓" : "✗"} ${spec.seat.padEnd(16)} ${where}`);
  }
}

try {
  let code = 0;
  if (cmd === "list") await cmdList();
  else if (cmd === "weld") code = await cmdWeld(getFleet(fleetName));
  else if (cmd === "up") code = await cmdUp(getFleet(fleetName));
  else if (cmd === "status") await cmdStatus(getFleet(fleetName));
  else if (cmd === "adopt") code = await cmdAdopt(getFleet(fleetName));
  else {
    console.log("usage: bin/fleet list | weld <fleet> | up <fleet> [--seat S]... [--resume] [--dry-run] | status <fleet> | adopt <fleet> --seat S --terminal <handle> [--force] [--dry-run]");
    code = cmd ? 2 : 0;
  }
  process.exit(code);
} catch (e) {
  console.error(`fleet: ${e.message}`);
  process.exit(1);
}
