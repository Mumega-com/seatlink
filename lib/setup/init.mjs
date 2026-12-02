// `seatlink init`: guided setup in plain words. Safe to run again: every answer defaults to what
// the config already says, and `seatlink init --host-id <id>` finishes a setup that was waiting for
// the admin.
//
// What it does, in order:
//   1. checks Node and the orca CLI, and lists your Orca bots;
//   2. asks which bots to wake, and each bot's mupot agent id;
//   3. makes this computer's key pair (or keeps the one you have): private half stays on disk;
//   4. takes the host id from your admin, or writes the enrollment request to send them;
//   5. writes ONE fleet, marked "managed_by": "seatlink init", and leaves every other fleet alone;
//   6. installs and starts the always-on background service (the default for a new setup;
//      `--no-service` leaves serving to the Orca plugin). A config that already exists and is
//      served by the plugin is never switched here: init says the one command that switches.
// It never calls mupot: the guest has no admin power, and seatlink holds no mupot sign-in.
// Registering the key and granting wake are a human admin's calls (see enrollmentRequest).

import fs from "node:fs";
import path from "node:path";
import { configHome, parseConfig, writeConfigFile } from "../config-file.mjs";
import { configLocation } from "./cli-config.mjs";
import { createHostKey, keyFileProblem, publicKeyX } from "./hostkey.mjs";
import { installService, lingerNote, serviceStatus } from "./service-install.mjs";
import { SWITCH_STEPS } from "./switch.mjs";

export const MANAGED_BY = "seatlink init";
export const DEFAULT_API = "https://mupot.mumega.com";
export const DEFAULT_TENANT = "mumega";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (s) => typeof s === "string" && UUID.test(s);

// Names come from Orca and the OS. They end up in a request a human admin reads and acts on, so
// no control character (a newline could forge an extra line) and no runaway length.
export const plain = (s, max = 64) => String(s ?? "").replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, " ").trim().slice(0, max);

export const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "bot";

// `orca bot list --json` → [{ id, name, agent, paused }]. Never throws.
export async function listBots({ run, orcaCli }) {
  const r = await run(orcaCli, ["bot", "list", "--json"], { timeoutMs: 20_000 });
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
export function enrollmentRequest({ host: rawHost, api, tenant, x, bots: rawBots, hostId = null }) {
  const host = plain(rawHost);
  const bots = rawBots.map((b) => ({ ...b, name: plain(b.name) }));
  const lines = [];
  const hostSlug = `${slug(host)}-orca-host`;
  lines.push("Seatlink enrollment request");
  lines.push("");
  lines.push(`Computer: ${host}`);
  lines.push(`Mupot: ${api} (workspace "${tenant}")`);
  lines.push("Please let this computer wake these mupot agents when they get mail:");
  for (const b of bots) lines.push(`  - ${b.name}: agent ${b.agent_id}`);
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
    lines.push(` (The host already exists: ${hostId}. If its key is not registered yet:`);
    lines.push(`  register_agent_key { agent: "${hostId}", public_key: "${x}" })`);
  }
  const h = hostId ?? "<HOST ID>";
  lines.push(` ${hostId ? "1" : "4"}. One grant per agent (an org admin, or a lead of that agent's squad):`);
  for (const b of bots) lines.push(`    seat_event_grant { agent_id: "${b.agent_id}", host_agent_id: "${h}", reason: "seatlink on ${host} wakes ${b.name}" }`);
  lines.push("    If an agent asks for these instead, mupot sends its human one approval card per grant");
  lines.push("    (\"let a host receive an agent's seat events\"), and the human taps Approve.");
  lines.push("");
  lines.push(hostId ? "Then tell me when the grants are done." : `Then send me the HOST ID. I finish with: seatlink init --host-id <HOST ID>`);
  return lines.join("\n");
}

function existingManaged(config) {
  return (config?.fleets ?? []).find((f) => f.managed_by === MANAGED_BY) ?? null;
}

// Builds the new config: the managed fleet is replaced or added, nothing else is touched.
export function buildConfig({ old, api, tenant, host, hostId, keyFile, bots, fleetName, service = true }) {
  const isNew = !old;
  const base = old ? { ...old } : { config_version: 1, ...(service ? { serve: "headless", serve_lock: true } : {}) };
  base.mupot_api_url = api;
  base.mupot_tenant = tenant;
  const others = (old?.fleets ?? []).filter((f) => f.managed_by !== MANAGED_BY);
  const taken = new Set(others.flatMap((f) => (f.seats ?? []).map((s) => s.seat)));
  const seats = bots.map((b) => {
    // Unique against every seat name in the file, however many collide.
    const base = slug(b.name);
    let name = base;
    for (let n = 2; taken.has(name); n++) name = n === 2 ? `${base}-${slug(host)}` : `${base}-${slug(host)}-${n - 1}`;
    taken.add(name);
    return { seat: name, harness: b.harness, mupot_agent_id: b.agent_id, delivery_kind: "bot", bot_id: b.bot_id, bot_name: b.name, bot_mail_type: "handoff", inbox_mode: "attached", enabled: true };
  });
  const fleet = { name: fleetName, managed_by: MANAGED_BY, host, mode: "live", transport: "channel", auth_mode: "oauth-harness", ...(hostId ? { host_agent_id: hostId } : {}), host_key_file: keyFile, seats };
  base.fleets = [...others, fleet];
  return { config: base, isNew };
}

const STEP = (io, n, total, title) => {
  io.say("");
  io.say(`Step ${n} of ${total} — ${title}`);
};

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
      what: listed.reason === "orca_missing" ? "The orca command was not found." : "Seatlink could not list your Orca bots.",
      todo: "Open the Orca app, and check that `orca bot list` works in a terminal (Orca → Settings can install the `orca` command). Then run `seatlink init` again.",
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
  const prev = existingManaged(old);

  // 2. Mupot and bots
  STEP(io, 2, total, "Your mupot and your bots");
  const api = (opt.api ?? (await io.ask("Mupot address", old?.mupot_api_url ?? DEFAULT_API)) ?? DEFAULT_API).replace(/\/+$/, "");
  if (!/^https:\/\/[^/\s]+$/.test(api)) {
    io.fail({ what: `"${api}" is not a mupot address like https://mupot.mumega.com`, todo: "Run seatlink init again and type the address your admin gave you." });
    return 1;
  }
  const tenant = opt.tenant ?? (await io.ask("Mupot workspace name", old?.mupot_tenant ?? DEFAULT_TENANT)) ?? DEFAULT_TENANT;
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(tenant)) {
    io.fail({ what: `"${tenant}" is not a workspace name.`, todo: "Ask your admin for the workspace name (usually mumega)." });
    return 1;
  }
  // The address and workspace are shared by every fleet in the file: init never moves other fleets.
  const othersExist = (old?.fleets ?? []).some((f) => f.managed_by !== MANAGED_BY);
  if (othersExist && ((old.mupot_api_url && old.mupot_api_url.replace(/\/+$/, "") !== api) || (old.mupot_tenant && old.mupot_tenant !== tenant))) {
    io.fail({ what: `Your config's other fleets use ${old.mupot_api_url ?? DEFAULT_API} (workspace "${old.mupot_tenant ?? "?"}"), and one file has one mupot.`, todo: "Keep the same mupot address and workspace, or set ORCA_SEATLINK_CONFIG to a separate file for the other mupot.", who: "you" });
    return 1;
  }

  const prevSeats = new Map((prev?.seats ?? []).map((s) => [s.bot_id, s]));
  let chosen = [];
  if (opt.bots?.length) {
    // --bot NAME=AGENT_ID (name or Orca bot id), for scripts and repeat runs.
    for (const spec of opt.bots) {
      const [who, agent] = String(spec).split("=");
      const bot = listed.bots.find((b) => b.id === who || b.name.toLowerCase() === String(who).toLowerCase());
      if (!bot) {
        io.fail({ what: `There is no Orca bot "${who}" on this computer.`, todo: `Pick one of: ${listed.bots.map((b) => b.name).join(", ") || "(none)"}.` });
        return 1;
      }
      chosen.push({ bot, agent });
    }
  } else {
    if (!listed.bots.length) {
      io.fail({ what: "Orca has no bots on this computer yet.", todo: "Create a bot in Orca first, then run seatlink init again." });
      return 1;
    }
    io.say("  Your Orca bots:");
    listed.bots.forEach((b, i) => io.say(`    ${i + 1}) ${b.name} (${b.agent})${b.paused ? " — paused" : ""}${prevSeats.has(b.id) ? " — set up already" : ""}`));
    const def = listed.bots.map((b, i) => (prevSeats.has(b.id) ? i + 1 : null)).filter(Boolean).join(",");
    const pick = (await io.ask("Which bots should seatlink wake? Numbers, separated by commas", def)) ?? def;
    const nums = String(pick).split(/[\s,]+/).filter(Boolean).map(Number);
    if (!nums.length || nums.some((n) => !Number.isInteger(n) || n < 1 || n > listed.bots.length)) {
      io.fail({ what: `"${pick}" is not a list of bot numbers.`, todo: "Run seatlink init again and type numbers from the list, like 1,3." });
      return 1;
    }
    chosen = [...new Set(nums)].map((n) => ({ bot: listed.bots[n - 1], agent: null }));
    io.say("  Each bot has its own mupot agent id (a long id like 1b2c3d4e-...). To find it, ask the bot in");
    io.say('  Orca: "call mupot boot_context and tell me your agent id".');
  }
  const bots = [];
  for (const { bot, agent } of chosen) {
    const id = agent ?? (await io.ask(`Mupot agent id for ${bot.name}`, prevSeats.get(bot.id)?.mupot_agent_id ?? ""));
    if (!isUuid(id)) {
      io.fail({ what: `"${id ?? ""}" is not a mupot agent id.`, todo: `Ask ${bot.name}: "call mupot boot_context and tell me your agent id", then run seatlink init again.` });
      return 1;
    }
    bots.push({ name: bot.name, bot_id: bot.id, harness: bot.agent, agent_id: id.toLowerCase() });
  }
  const dup = bots.find((b, i) => bots.findIndex((c) => c.agent_id === b.agent_id) !== i);
  if (dup) {
    io.fail({ what: `Two bots were given the same mupot agent id (${dup.agent_id}).`, todo: "Each bot needs its own mupot agent. Ask your admin for one per bot." });
    return 1;
  }
  for (const f of (old?.fleets ?? []).filter((x) => x.managed_by !== MANAGED_BY)) {
    for (const s of f.seats ?? []) {
      const clash = s.enabled !== false && bots.find((b) => b.agent_id === s.mupot_agent_id);
      if (clash) {
        io.fail({ what: `Agent ${clash.agent_id} is already woken by seat "${s.seat}" in fleet "${f.name}" of your config. One agent can have only one waker.`, todo: `Remove or disable that seat first (set "enabled": false), then run seatlink init again.` });
        return 1;
      }
    }
  }
  io.ok(`Seatlink will wake: ${bots.map((b) => b.name).join(", ")}`);

  // 3. Key
  STEP(io, 3, total, "This computer's key");
  const keyFile = opt.keyFile ?? prev?.host_key_file ?? path.join(configHome(deps.env, deps.home), "host-key.jwk");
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
    io.fail({ what: `The key file ${keyFile} is ${problem}.`, todo: problem.startsWith("readable by others") ? `Run: chmod 600 ${keyFile}` : "Move it away and run seatlink init again to make a new one (your admin must then register the new public key).", who: "you" });
    return 1;
  }
  io.say(`  Public key (safe to share): ${x}`);

  // 4. Host id
  STEP(io, 4, total, "This computer's mupot identity (host id)");
  io.say("  Mupot knows this computer by a host id, which your mupot admin creates once.");
  let hostId = opt.hostId ?? prev?.host_agent_id ?? null;
  if (!opt.hostId) {
    const a = await io.ask("Paste the host id from your admin, or press Enter if you do not have one yet", hostId ?? "");
    hostId = a ? a : null;
  }
  if (hostId !== null && !isUuid(hostId)) {
    io.fail({ what: `"${hostId}" is not a host id.`, todo: "Copy the host id exactly as your admin sent it, then run: seatlink init --host-id <host id>" });
    return 1;
  }
  hostId = hostId?.toLowerCase() ?? null;
  const request = enrollmentRequest({ host, api, tenant, x, bots, hostId });
  const reqFile = path.join(configHome(deps.env, deps.home), "enrollment-request.txt");
  fs.mkdirSync(path.dirname(reqFile), { recursive: true, mode: 0o700 });
  const rfd = fs.openSync(reqFile, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_NOFOLLOW, 0o600);
  try {
    fs.writeSync(rfd, request + "\n");
  } finally {
    fs.closeSync(rfd);
  }
  if (!hostId) {
    io.say("  You don't have a host id yet. Send this request to your mupot admin (it is also saved in");
    io.say(`  ${reqFile}):`);
  } else {
    io.ok(`Host id: ${hostId}`);
    io.say(`  Your admin also needs to grant each bot. If that is not done yet, send them this (saved in ${reqFile}):`);
  }
  io.say("");
  for (const l of request.split("\n")) io.say(`    ${l}`);

  // 5. Write
  STEP(io, 5, total, "Saving your config");
  const fleetName = prev?.name ?? `seatlink-${slug(host)}`;
  const { config, isNew } = buildConfig({ old, api, tenant, host, hostId, keyFile, bots, fleetName, service: !opt.noService });
  io.say(`  Fleet "${fleetName}" on ${host}: ${bots.length} bot(s), host id ${hostId ?? "not yet"}.`);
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
    if (!hostId) io.say("  · Send the enrollment request to your admin. With the host id they send back, run: seatlink init --host-id <host id>");
    io.say(`  · Your admin or human approves one grant per bot (${bots.map((b) => b.name).join(", ")}). Until then, doctor says "not granted".`);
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
  if (!hostId) io.note("It waits for the host id: until then it cannot connect, and nothing is woken.");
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
