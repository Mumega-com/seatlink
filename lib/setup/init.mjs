// `seatlink init`: guided setup in plain words. Safe to run again: every answer defaults to what
// the config already says. The guest never types or sees a host id: seatlink finds it from its own
// key once an admin registers that key (lib/host-identity.mjs). `--host-id` stays as an override.
//
// What it does, in order:
//   1. checks Node and the orca CLI, and lists your Orca bots;
//   2. asks for the mupot address and workspace (Enter keeps the defaults);
//   3. makes this computer's key pair (or keeps the one you have): private half stays on disk;
//   4. asks mupot whether an admin has registered the key yet (one signed request; the answer is
//      the host id and the agents this computer may wake, saved in the config). Each agent maps to
//      the local Orca bot of the same name (lib/grant-seats.mjs); it asks only when two could match,
//      by bot name. If not approved yet: asks mupot for an approval link (lib/approval-link.mjs) and
//      shows it with its short code, so the person can approve from a browser; where mupot has no
//      such link, shows the ONE code to send the admin instead;
//   5. writes ONE fleet, marked "managed_by": "seatlink init", and leaves every other fleet alone;
//   6. installs and starts the always-on background service (the default for a new setup;
//      `--no-service` leaves serving to the Orca plugin). A config that already exists and is
//      served by the plugin is never switched here: init says the one command that switches.
// Its only mupot call is that signed lookup: the guest has no admin power, and seatlink holds no
// mupot sign-in. Registering the key and granting wake are a human admin's calls (see enrollmentRequest).

import fs from "node:fs";
import path from "node:path";
import { configHome, parseConfig, writeConfigFile } from "../config-file.mjs";
import { configLocation } from "./cli-config.mjs";
import { createHostKey, keyFileProblem, publicKeyX } from "./hostkey.mjs";
import { installService, lingerNote, serviceStatus, findOrca, notOrca } from "./service-install.mjs";
import { SWITCH_STEPS } from "./switch.mjs";
import { loadHostKey } from "../channel.mjs";
import { mupotOrigin, waitingWords, whoamiByKey } from "../host-identity.mjs";
import { approvalBotSpecs, approvalLines, createApprovalCache, waitingWordsFor } from "../approval-link.mjs";
import { MANAGED_BY, matchGrants, adoptRenamed, aroundKept, keptAsItWas, keptSeats, holds, reservedBotIds, sharesPot, leftOutStopped, seatFor, slug, stoppedSeats, switchedOffBotIds, switchedOffLine } from "../grant-seats.mjs";

export { MANAGED_BY, slug };
export const DEFAULT_API = "https://mupot.mumega.com";
export const DEFAULT_TENANT = "mumega";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (s) => typeof s === "string" && UUID.test(s);

// Names come from Orca and the OS. They end up in a request a human admin reads and acts on, so
// no control character (a newline could forge an extra line) and no runaway length.
export const plain = (s, max = 64) => String(s ?? "").replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, " ").trim().slice(0, max);


// `orca bot list --json` → [{ id, name, agent, paused }]. Never throws.
// With the person's environment it first finds which `orca` is Orca's; the running service has only
// the one on its own PATH.
export async function listBots(deps) {
  const { run, orcaCli, env } = deps;
  const found = env ? await findOrca(deps) : null;
  if (found && !found.orca && found.other) return { ok: false, reason: "orca_missing", other: found.other };
  const r = await run(found?.orca ?? orcaCli, ["bot", "list", "--json"], { timeoutMs: 20_000 });
  let parsed = null;
  try {
    parsed = JSON.parse(r.stdout);
  } catch {
    parsed = null;
  }
  const bots = parsed?.ok ? parsed.result?.bots : null;
  if (!Array.isArray(bots)) return { ok: false, reason: r.code === "ENOENT" ? "orca_missing" : parsed?.error?.message ? "orca_error" : "orca_unreachable" };
  return {
    ok: true,
    bots: bots
      .filter((b) => typeof b?.id === "string" && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(b.id) && typeof b?.name === "string" && plain(b.name))
      .map((b) => ({ id: b.id, name: plain(b.name), agent: typeof b.agent === "string" && /^[a-z0-9._-]{1,32}$/i.test(b.agent) ? b.agent : "claude", paused: b.paused === true })),
  };
}

// The message the guest sends to their mupot admin. Public information only: names, ids, the
// PUBLIC key. Exactly the calls the admin runs, in order, from a human mupot session.
export function enrollmentRequest({ host: rawHost, api, tenant, x, bots: rawBots, localBots = [], hostId = null, approval = null }) {
  const host = plain(rawHost);
  const known = rawBots.map((b) => ({ ...b, name: plain(b.name) }));
  // Bots whose agent the guest does not know: the admin picks the agent; seatlink matches it by name.
  const bots = known.length ? known : localBots.map((n) => ({ name: plain(n), agent_id: null }));
  const lines = [];
  const hostSlug = `${slug(host)}-orca-host`;
  lines.push("Seatlink enrollment request");
  lines.push("");
  if (approval?.ok && !hostId) {
    // The one-link way first; the admin steps below stay as the fallback.
    for (const l of approvalLines(approval)) lines.push(l);
    lines.push("");
    lines.push("If that link does not work, the same request in an admin's own words:");
    lines.push("");
  }
  lines.push(`Computer: ${host}`);
  lines.push(`Mupot: ${api} (workspace "${tenant}")`);
  lines.push("Please let this computer wake these mupot agents when they get mail:");
  for (const b of bots) lines.push(b.agent_id ? `  - ${b.name}: agent ${b.agent_id}` : `  - the Orca bot "${b.name}"`);
  lines.push(`This computer's public key (Ed25519, public part only): ${x}`);
  lines.push("");
  lines.push("What it allows: this computer hears \"agent X has new mail (id, seq)\" for the agents above.");
  lines.push("It never sees mail text and cannot read, send or ack mail. Each bot still reads its own");
  lines.push("mail with its own sign-in. Revoking a grant stops the wake for that agent.");
  lines.push("");
  lines.push("For the admin. Run these from a human mupot session (an agent sign-in is refused):");
  if (!hostId) {
    lines.push(` 1. create_agent { squad: "<the squad these agents are in>", slug: "${hostSlug}", name: "Orca host ${host}",`);
    lines.push(`      purpose: "Seatlink host identity for ${host}: signs wake tickets only" }`);
    lines.push("    The new agent's id is the HOST ID. Being in the same squad gives the host standing there.");
    lines.push(` 2. mint_agent_token { agent: "<HOST ID>", expires_in_days: 1 }`);
    lines.push("    This only ties the host to a member, which step 3 needs. Nobody needs the token: do not");
    lines.push(`    send it. Revoke it at once: revoke_agent_token { agent: "<HOST ID>", token_id: "<its id>" }`);
    lines.push(` 3. register_agent_key { agent: "<HOST ID>", public_key: "${x}" }`);
  } else {
    lines.push(` 1. The host already exists (${hostId}). If its key is not registered yet:`);
    lines.push(`    register_agent_key { agent: "${hostId}", public_key: "${x}" }`);
  }
  const h = hostId ?? "<HOST ID>";
  lines.push(` ${hostId ? "2" : "4"}. One grant per agent (an org admin, or a lead of that agent's squad):`);
  for (const b of bots) lines.push(`    seat_event_grant { agent_id: "${b.agent_id ?? `<the mupot agent of Orca bot ${b.name}>`}", host_agent_id: "${h}", reason: "seatlink on ${host} wakes ${b.name}" }`);
  lines.push("    Seatlink matches each granted agent to the Orca bot of the same name (or the bot its runtime");
  lines.push("    label names, like \"claude-code (Orca bot NAME)\"), so the agent's name should match the bot's.");
  lines.push("    If a bot asks for this itself, mupot gives the bot a link for its person.");
  lines.push("");
  lines.push("Without these calls: open the bot's page in mupot, press Set up wake, then Confirm. Whoever");
  lines.push("owns the bot and this computer can do that. On an older mupot, or for somebody else's bot,");
  lines.push("an admin or the team's lead does it.");
  lines.push("");
  lines.push("Nothing to send back: this computer finds its host by itself once the key is registered,");
  lines.push("and starts waking each bot as soon as its grant is done.");
  return lines.join("\n");
}

function existingManaged(config, host) {
  return (config?.fleets ?? []).find((f) => f.managed_by === MANAGED_BY && (!f.host || f.host === host)) ?? null;
}

// Builds the new config: the managed fleet is replaced or added, nothing else is touched.
export function buildConfig({ old, api, tenant, host, hostId, keyFile, bots, fleetName, service = true, disabledSeats = [], stopped }) {
  const isNew = !old;
  const base = old ? { ...old } : { config_version: 1, ...(service ? { serve: "headless", serve_lock: true } : {}) };
  base.mupot_api_url = api;
  base.mupot_tenant = tenant;
  // Only this computer's managed fleet is replaced; fleets of other computers stay as they are.
  const mine = (f) => f.managed_by === MANAGED_BY && (!f.host || f.host === host);
  const others = (old?.fleets ?? []).filter((f) => !mine(f));
  const { host_agent_id: _, ...prev } = (old?.fleets ?? []).find(mine) ?? {};
  const taken = new Set([
    ...others.flatMap((f) => (f.seats || []).map((s) => s.seat)),
    ...disabledSeats.map((s) => s?.seat).filter(Boolean),
    ...bots.map((b) => b.seat?.seat).filter(Boolean),
  ]);
  // A seat that is kept stays as it is in the file; a new one is named unlike every other.
  const seats = [...bots.map((b) => b.seat ?? seatFor(b, taken, host)), ...disabledSeats];
  // Keys a person set in this fleet stay.
  const fleet = { mode: "live", transport: "channel", auth_mode: "oauth-harness", ...prev, name: fleetName, managed_by: MANAGED_BY, host, ...(hostId ? { host_agent_id: hostId } : {}), host_key_file: keyFile, seats };
  if (stopped) {
    if (stopped.length) fleet.stopped_seats = stopped;
    else delete fleet.stopped_seats;
  }
  base.fleets = [...others, fleet];
  return { config: base, isNew };
}

const STEP = (io, n, total, title) => {
  io.say("");
  io.say(`Step ${n} of ${total} — ${title}`);
};

// What happens to bots approved after this run, said as it is. The background service checks until
// it serves its first approved bots (then restarts once with them); later approvals need a re-run.
// The Orca plugin never looks bots up by itself.
export function laterWords(headless) {
  return headless
    ? "The background service keeps checking and wakes each bot once it is approved, also a bot you add later: you do not have to run seatlink again for it."
    : "In Orca plugin mode seatlink does not look up bots by itself: once they are approved, run seatlink connect --plugin.";
}

export async function init(args, deps) {
  const { io } = deps;
  const opt = args;
  const total = 6;
  io.say("Seatlink setup");
  io.say("Seatlink wakes your Orca bots when their mupot mail arrives. This takes about 10 minutes.");
  io.say("Nothing secret leaves this computer. You can run this again any time; your answers are kept.");

  // 1. Checks
  STEP(io, 1, total, "Checking this computer");
  io.ok(`Node ${process.version}`);
  const listed = await listBots(deps);
  if (!listed.ok) {
    io.fail({
      what: listed.reason === "orca_missing" ? `The orca command was not found.${notOrca(listed.other)}` : "Seatlink could not list your Orca bots.",
      todo: listed.reason === "orca_missing"
        ? "Run `seatlink init` again in a terminal inside Orca, where `orca` works."
        : "Open the Orca app, and check that `orca bot list` works in a terminal (Orca → Settings can install the `orca` command). Then run `seatlink init` again.",
      who: "you",
    });
    return 1;
  }
  io.ok(`Orca is running and has ${listed.bots.length} bot(s).`);
  const host = plain(deps.hostName);
  if (!host) {
    io.fail({ what: "Seatlink could not read this computer's name.", todo: "Set ORCA_SEATLINK_HOST to a short name for this computer, then run seatlink init again." });
    return 1;
  }
  io.ok(`This computer's name: ${host}`);

  const loc = configLocation(deps);
  let old = null;
  if (fs.existsSync(loc.file)) {
    try {
      old = parseConfig(fs.readFileSync(loc.file, "utf8"), loc.file);
    } catch (e) {
      io.fail({ what: `Your config ${loc.file} cannot be read: ${e.message}`, todo: e.next ?? `Fix it by hand, or move it away (for example to ${loc.file}.old) and run seatlink init again.`, who: "you" });
      return 1;
    }
    io.ok(`Using your config: ${loc.file}`);
  } else io.ok(`Your config will be: ${loc.file}`);
  let prev = existingManaged(old, host);

  // 2. Mupot and bots
  STEP(io, 2, total, "Your mupot");
  const typed = (opt.api ?? (await io.ask("Mupot address", old?.mupot_api_url ?? DEFAULT_API)) ?? DEFAULT_API).replace(/\/+$/, "");
  // Pinned: every signed request goes to exactly this origin (no user part, default port, https).
  const api = mupotOrigin(typed);
  if (!api) {
    io.fail({ what: `"${plain(typed, 200)}" is not a mupot address like https://mupot.mumega.com (https, no user name, no port, no path).`, todo: "Run seatlink init again and type the address your admin gave you." });
    return 1;
  }
  const tenant = opt.tenant ?? (await io.ask("Mupot workspace name", old?.mupot_tenant ?? DEFAULT_TENANT)) ?? DEFAULT_TENANT;
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(tenant)) {
    io.fail({ what: `"${tenant}" is not a workspace name.`, todo: "Ask your admin for the workspace name (usually mumega)." });
    return 1;
  }
  // The address and workspace are shared by every fleet in the file: init never moves other fleets.
  const othersExist = (old?.fleets ?? []).some((f) => sharesPot(f, host));
  if (othersExist && ((old.mupot_api_url && old.mupot_api_url.replace(/\/+$/, "") !== api) || (old.mupot_tenant && old.mupot_tenant !== tenant))) {
    io.fail({ what: `Your config's other fleets use ${old.mupot_api_url ?? DEFAULT_API} (workspace "${old.mupot_tenant ?? "?"}"), and one file has one mupot.`, todo: "Keep the same mupot address and workspace, or set ORCA_SEATLINK_CONFIG to a separate file for the other mupot.", who: "you" });
    return 1;
  }

  // 3. Key
  STEP(io, 3, total, "This computer's key");
  const keyFile = opt.keyFile ?? (prev?.host_key_file || (old?.fleets ?? []).find((f) => f.managed_by === MANAGED_BY && f.host_key_file && fs.existsSync(f.host_key_file))?.host_key_file || path.join(configHome(deps.env, deps.home), "host-key.jwk"));
  let x;
  const problem = keyFileProblem(keyFile, { uid: deps.uid });
  if (problem === null) {
    x = publicKeyX(keyFile);
    io.ok(`Using the key you already have: ${keyFile}`);
  } else if (problem === "missing") {
    try {
      x = createHostKey(keyFile);
    } catch (e) {
      io.fail({ what: `Seatlink could not make the key file ${keyFile}: ${e.message}`, todo: "Use a folder you own (the default is ~/.config/orca-seatlink), or pass --key-file with such a path.", who: "you" });
      return 1;
    }
    io.ok(`Made a new key pair. The private half is in ${keyFile} (only you can read it). Never share that file.`);
  } else {
    io.fail({ what: `The key file ${keyFile} is ${problem}.`, todo: problem.startsWith("readable by others") ? `Run: chmod 600 ${keyFile}` : "Move it away and run seatlink init again to make a new one, then approve the computer again with the link it shows (without a link, your admin registers the new key).", who: "you" });
    return 1;
  }
  if (opt.verbose) io.say(`  Public key (safe to share): ${x}`);

  // 4. Approval and bots: mupot says which agents this computer may wake; each maps to a local
  // Orca bot by name. No id is typed; a question is asked only when two bots could match.
  STEP(io, 4, total, "Approval and your bots");
  // Will the background service serve this computer? It alone picks up approved bots by itself.
  const headlessLater = old ? old.serve === "headless" || old.serve === "launchd" : !opt.noService;
  let hostId = opt.hostId ?? null;
  if (hostId !== null && !isUuid(hostId)) {
    io.fail({ what: `"${hostId}" is not a host id.`, todo: "Leave out --host-id: seatlink finds this computer's host by itself." });
    return 1;
  }
  hostId = hostId?.toLowerCase() ?? null;
  // Seats that stand are kept as they are (lib/grant-seats.mjs keptSeats).
  let prevSeats = [];
  const stillOn = (granted, stopped) => keptSeats(old, { host, granted, stopped, bots: listed.bots }).map((s) => {
    const bot = listed.bots.find((b) => b.id === s.bot_id);
    return { name: bot?.name ?? s.bot_name ?? s.seat, bot_id: s.bot_id, harness: bot?.agent ?? s.harness, agent_id: s.mupot_agent_id, seat: s };
  });
  const readPrev = () => {
    prev = existingManaged(old, host);
    prevSeats = (prev?.seats || []).filter((s) => s.enabled !== false);
  };
  readPrev();
  const prevBots = () => stillOn(null, []);
  let bots = [];
  let waiting = null;
  let lookup = null;
  let approval = null;
  if (opt.bots?.length) {
    // --bot NAME=AGENT_ID (name or Orca bot id): the old scripted form, kept for old setups.
    for (const spec of opt.bots) {
      const [who, agent] = String(spec).split("=");
      const bot = listed.bots.find((b) => b.id === who || b.name.toLowerCase() === String(who).toLowerCase());
      if (!bot) {
        io.fail({ what: `There is no Orca bot "${who}" on this computer.`, todo: `Pick one of: ${listed.bots.map((b) => b.name).join(", ") || "(none)"}.` });
        return 1;
      }
      if (!isUuid(agent)) {
        io.fail({ what: `"${agent ?? ""}" is not a mupot agent id.`, todo: "Leave out --bot: seatlink finds your bots by itself once they are approved." });
        return 1;
      }
      bots.push({ name: bot.name, bot_id: bot.id, harness: bot.agent, agent_id: agent.toLowerCase() });
    }
  }
  if (!(opt.hostId && opt.bots?.length)) {
    const key = loadHostKey(keyFile);
    const fetchImpl = deps.fetchImpl ?? fetch;
    lookup = key ? await whoamiByKey({ api, tenant, key, fetchImpl }) : { ok: false, reason: "no_key", retry: false };
    if (!lookup.ok && lookup.reason === "not_enrolled") {
      // Not approved yet: ask for a link the person can open and sign in on. Only the bots this
      // computer is set up to serve are named (--bot, else the saved seats, else every Orca bot); with
      // none, or on any refusal, the admin steps below are shown as before.
      const seats = opt.bots?.length ? bots.map((b) => ({ bot_name: b.name, bot_id: b.bot_id })) : prevSeats;
      approval = await (deps.approvals ?? createApprovalCache()).ask({ api, tenant, key, computer: deps.hostName, bots: approvalBotSpecs({ seats, listed, off: switchedOffBotIds(old, deps.hostName) }), fetchImpl });
      if (!approval.ok && approval.reason === "already_enrolled") {
        // mupot holds this key. Ask whoami again: if it answers now, the computer was approved in
        // the meantime. If it still says not_enrolled, mupot holds the key but will not accept it,
        // so keep the reason: the person is told (and what to do) instead of the plain admin text.
        lookup = await whoamiByKey({ api, tenant, key, fetchImpl });
        if (lookup.ok) approval = null;
      }
    }
    if (!lookup.ok) waiting = lookup.reason;
    else if (hostId && hostId !== lookup.hostAgentId) {
      io.note("The host you gave with --host-id is not the one mupot has for this computer's key. Using yours; your bots are not looked up.");
      lookup = null;
    } else {
      hostId = lookup.hostAgentId;
      old = adoptRenamed(old, { host, hostAgentId: hostId });
      readPrev();
    }
  }
  if (!hostId) hostId = prev?.host_agent_id ?? null;
  if (lookup?.ok) io.ok(opt.hostId ? "Using the host you gave with --host-id." : "mupot has approved this computer.");
  else if (hostId) io.ok(opt.hostId ? "Using the host you gave with --host-id." : "This computer was approved earlier.");
  if (hostId && opt.verbose) io.say(`  Host id: ${hostId}`);

  if (!opt.bots?.length && lookup?.ok) {
    const all = lookup.granted ?? [];
    // An agent a hand-made fleet already wakes stays with it; a bot a hand-made fleet already uses is
    // never offered for a second agent.
    const manualAgents = new Map();
    for (const f of (old?.fleets ?? []).filter((x) => x.managed_by !== MANAGED_BY && holds(x) && (!x.host || x.host === host))) {
      for (const st of f.seats || []) if (st.enabled !== false) manualAgents.set(st.mupot_agent_id, f.name);
    }
    const kept = stillOn(lookup.granted, lookup.stopped);
    const granted = all.filter((a) => {
      if (!manualAgents.has(a.agent_id)) return true;
      io.note(`"${a.name || a.slug}" is already woken by your fleet "${manualAgents.get(a.agent_id)}"; left as it is.`);
      return false;
    });
    const reserved = reservedBotIds(old, host, { exceptManaged: true });
    const rest = aroundKept(kept, { granted: lookup.granted && granted, bots: listed.bots.filter((b) => !reserved.has(b.id)), off: switchedOffBotIds(old, host) });
    for (const k of rest.unclear) io.note(keptAsItWas(k.name));
    const localBots = rest.bots;
    if (!all.length) {
      io.say("  Waiting for the approval of your bots, on the bot's page in mupot.");
      io.say(`  ${laterWords(headlessLater)}`);
    }
    const keep = new Map(prevSeats.map((s) => [s.mupot_agent_id, s.bot_id]));
    const m = matchGrants(rest.granted, localBots, { keep });
    const picked = new Map(m.matched.map(({ agent, bot }) => [agent.agent_id, bot]));
    for (const { agent, choices, labelMissing, boundConflict } of m.ambiguous.filter((a) => !rest.explained(a.agent))) {
      const label = agent.name || agent.slug || "one of your bots";
      if (boundConflict) {
        const botLabel = choices[0]?.name ? ` "${choices[0].name}"` : "";
        io.note(`mupot bound more than one agent to Orca bot${botLabel} (id "${boundConflict}"), so "${label}" is not woken here. Ask your admin to fix the conflicting binding on mupot.`);
        continue;
      }
      const free = choices.filter((b) => ![...picked.values()].some((p) => p.id === b.id));
      const why = labelMissing
        ? `mupot says "${label}" runs as the Orca bot "${labelMissing}", but no bot here has that name.`
        : `More than one Orca bot could be "${label}" (${choices.map((b) => b.name).join(", ")}).`;
      if (!free.length || opt.yes) {
        io.note(`${why} It is not woken here for now. Run seatlink init in a terminal to choose.`);
        continue;
      }
      if (labelMissing) io.say(`  ${why}`);
      io.say(`  Which Orca bot is "${label}"?`);
      free.forEach((b, i) => io.say(`    ${i + 1}) ${b.name}`));
      io.say("    0) none of these");
      const a = await io.ask("Number", "");
      const n = Number(a);
      if (Number.isInteger(n) && n >= 1 && n <= free.length) picked.set(agent.agent_id, free[n - 1]);
      else io.note(`"${label}" is not woken here for now. Run seatlink init again to choose.`);
    }
    for (const agent of m.unmatched.filter((a) => !rest.explained(a))) {
      io.note(
        agent.orca_bot_id_invalid
          ? `mupot sent an invalid Orca bot id for "${agent.name || agent.slug}", so it is not woken. End the wake on the bot's page in mupot, then set it up again. If that does not help, ask an admin.`
          : agent.orca_bot_id
            ? `mupot lets this computer wake "${agent.name || agent.slug}", but no Orca bot here has id "${agent.orca_bot_id}". Restore the bot in Orca or re-approve it, then run seatlink init again.`
            : `mupot lets this computer wake "${agent.name || agent.slug}", but no Orca bot here has that name. Create or rename the bot in Orca, then run seatlink init again.`,
      );
    }
    bots.push(...kept);
    for (const agent of rest.granted) {
      const bot = picked.get(agent.agent_id);
      if (bot) bots.push({ name: bot.name, bot_id: bot.id, harness: bot.agent, agent_id: agent.agent_id });
    }
  } else if (!opt.bots?.length) bots = prevBots();

  if (!hostId) {
    const w = waitingWordsFor(waiting, x, approval, { keyFile });
    if (approval?.ok) {
      io.say(`  ${w.what}`);
      io.say("");
      const lines = approvalLines(approval);
      for (const l of lines.slice(0, -1)) io.say(`  ${l}`);
      io.say("");
      io.say(`  ${lines.at(-1)}`);
      io.say("");
      io.say("  Nothing to send to anyone. (If the link does not work, the notes for your admin are in the file named below.)");
    } else if (w.mismatch) {
      // The workspace name or the server is wrong: no link, no code, and nothing for an admin to do yet.
      io.fail(w);
    } else {
      io.say(`  ${waitingWords(waiting, x).what}`);
      io.say("");
      io.say(`  Send this code to your admin: ${x}`);
      io.say("");
      io.say(w.note ? "  Why there is no link, and what you can do, is below." : "  That is all they need from you.");
    }
    io.say(`  ${laterWords(headlessLater)}`);
    // Anything beyond the plain "not approved yet": a different reason, or why no link was made.
    if (waiting !== "not_enrolled") io.note(`${w.what} ${w.todo}`);
    else if (w.note) io.note(w.note);
  }
  // Only a fleet that wakes, on this computer, can clash with what is about to be saved.
  for (const f of (old?.fleets ?? []).filter((x) => x.managed_by !== MANAGED_BY && holds(x) && (!x.host || x.host === host))) {
    for (const s of f.seats || []) {
      const botClash = s.enabled !== false && bots.find((b) => b.bot_id === s.bot_id && b.agent_id !== s.mupot_agent_id);
      if (botClash) {
        io.fail({ what: `The Orca bot ${botClash.name} is already used by seat "${s.seat}" in fleet "${f.name}" of your config. One bot wakes one agent.`, todo: "Pick another bot, or remove that seat first, then run seatlink init again.", who: "you" });
        return 1;
      }
      const clash = s.enabled !== false && bots.find((b) => b.agent_id === s.mupot_agent_id);
      if (clash) {
        io.fail({ what: `${clash.name} is already woken by seat "${s.seat}" in fleet "${f.name}" of your config. One agent can have only one waker.`, todo: `Remove or disable that seat first (set "enabled": false), then run seatlink init again.` });
        return 1;
      }
    }
  }
  if (bots.length) io.ok(`Seatlink will wake: ${bots.map((b) => b.name).join(", ")}`);

  const request = enrollmentRequest({ host, api, tenant, x, bots, localBots: listed.bots.map((b) => b.name), hostId, approval });
  const reqFile = path.join(configHome(deps.env, deps.home), "enrollment-request.txt");
  fs.mkdirSync(path.dirname(reqFile), { recursive: true, mode: 0o700 });
  const rfd = fs.openSync(reqFile, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_NOFOLLOW, 0o600);
  try {
    fs.writeSync(rfd, request + "\n");
  } finally {
    fs.closeSync(rfd);
  }
  if (!hostId && approval?.reason !== "code_mismatch") io.say(`  (${approval?.ok ? "If the link does not work: step-by-step notes for your admin" : "Step-by-step notes for your admin"} are in ${reqFile}.)`);
  if (opt.verbose) for (const l of request.split("\n")) io.say(`    ${l}`);

  // 5. Write
  STEP(io, 5, total, "Saving your config");
  const fleetName = prev?.name ?? `seatlink-${slug(host)}`;
  const stopped = lookup?.ok ? stoppedSeats(old, { host, granted: lookup.granted, stopped: lookup.stopped }) : undefined;
  const disabledSeats = (prev?.seats || []).filter((s) => s?.enabled === false);
  const { config, isNew } = buildConfig({ old, api, tenant, host, hostId, keyFile, bots, fleetName, service: !opt.noService, disabledSeats, stopped });
  const offLine = listed?.ok ? switchedOffLine(old, { host, bots: listed.bots }) : null;
  if (offLine) io.note(offLine);
  if (lookup?.ok) for (const l of leftOutStopped(old, { host, granted: lookup.granted, stopped: lookup.stopped, bots: listed.bots, served: bots })) io.note(l);
  io.say(`  Fleet "${fleetName}" on ${host}: ${bots.length ? bots.map((b) => b.name).join(", ") : "no bot yet"}; ${hostId ? "approved by mupot" : "waiting for approval"}.`);
  if (!isNew && old.fleets.length > (prev ? 1 : 0)) io.say(`  Your other ${old.fleets.length - (prev ? 1 : 0)} fleet(s) stay exactly as they are.`);
  if (!opt.yes && !(await io.confirm(`Save to ${loc.file}?`, true))) {
    io.say("  Nothing was saved. Your key file stays where it is.");
    return 1;
  }
  writeConfigFile(loc.file, config);
  io.ok(`Saved ${loc.file}${isNew ? "" : ` (the old one is ${loc.file}.bak)`}`);

  // 6. Service
  STEP(io, 6, total, "Running in the background");
  const headless = config.serve === "headless" || config.serve === "launchd";
  const next = () => {
    io.say("");
    io.say("What happens next:");
    if (!hostId && approval?.ok) io.say("  · Open the link above and approve this computer; that covers its bots too.");
    else if (!hostId && approval?.reason === "code_mismatch") io.say("  · Fix the workspace name (seatlink init shows it), then run seatlink doctor.");
    else if (!hostId) io.say(`  · Send this code to your admin: ${x}.`);
    if (approval?.ok && !hostId) io.say(`  · ${laterWords(headless)}`);
    else if (approval?.reason !== "code_mismatch" && (!hostId || (!bots.length && !offLine))) io.say(`  · ${hostId ? "For each bot: open its page in mupot, press Set up wake, then Confirm." : "Your admin approves your bots (one grant each)."} ${laterWords(headless)}`);
    io.say("  · Check everything: seatlink doctor");
    io.say("  · Check one wake: seatlink doctor --self-test <bot>");
  };
  if (opt.noService && !headless) {
    io.say("  You chose --no-service: the Orca plugin serves this computer instead of a background service.");
    io.say("  In Orca → Settings → Plugins, add the folder `seatlink plugin-path` prints, and enable it.");
    io.say(`  To switch to the always-on background service later: ${SWITCH_STEPS(loc.file)}`);
    next();
    return 0;
  }
  if (!headless) {
    io.say('  This computer is served by the Orca plugin (your config has no "serve": "headless"). seatlink init');
    io.say(`  does not change that by itself. To switch to the always-on background service: ${SWITCH_STEPS(loc.file)}`);
    next();
    return 0;
  }
  if (opt.noService) {
    io.say("  --no-service: the background service was not installed or restarted. Your config says it is this");
    io.say("  computer's server, so start it when you are ready: seatlink service install");
    next();
    return 0;
  }
  const r = await installService({ ...deps, configFile: loc.file, config });
  if (!r.ok) {
    io.fail(r);
    io.say(`  Your config is saved (${loc.file}). When the problem above is fixed, run: seatlink service install`);
    return 1;
  }
  await sayServiceState(io, deps, r.file);
  if (!hostId) io.note("It waits for mupot to approve this computer, checking now and then. Nothing is woken until then.");
  next();
  return 0;
}

// Says "running" only when the service manager reports it running.
export async function sayServiceState(io, deps, file) {
  const st = await serviceStatus(deps);
  if (st.running) io.ok(`Background service running${st.pid ? ` (pid ${st.pid})` : ""}. It starts again every time you log in (${file}).`);
  else io.note(`Background service installed and started, but it is not confirmed running yet (the service manager says: ${st.detail ?? "unknown"}). Check in a moment: seatlink service status`);
  const linger = await lingerNote(deps);
  if (linger) io.note(linger);
}
