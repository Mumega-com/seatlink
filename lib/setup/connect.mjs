// `seatlink connect`: one-command computer & Orca bot pairing (wake-only, flight_control = 0).
//
// Six phases, reusing existing Seatlink modules with zero bot token reads and zero manual JSON:
//   1. Detect Node >= 22, Orca CLI, and local Orca bots (`orca bot list --json`).
//   2. Create or reuse this computer's 0600 Ed25519 host key and compute its Crockford code.
//   3. Signed `whoamiByKey` (pinned HTTPS origin, exact pot `--tenant`, redirect: "manual"). If not
//      enrolled or any non-paused local bot is absent from both `whoami.granted` and `whoami.stopped`,
//      call v2 `requestApproval` (auto-falling back to v1 on older pots), verify `code === localCode`
//      and strict no-query `acceptUrl`, show Code + URL, auto-open browser unless `--no-open` /
//      headless / non-TTY. An approved computer with the background service does not wait: the
//      service picks a later approval up. Otherwise poll until the person has decided, unless
//      `--no-wait`. What was approved is saved; the bots that were not are named.
//   4. Write `~/.config/orca-seatlink/fleets.json` (`serve: "headless"`, `serve_lock: true`) and
//      install/verify the launchd/systemd daemon — OR with `--plugin`, omit the daemon, enforce the
//      single-server `serve.lock` invariant, and print `seatlink plugin-path`.
//   5. Continuous 4m local bot discovery stays active via `watchGrants` (`managed_by: "seatlink init"`).
//   6. Live readiness + honest `whoami.handback` probe: check `whoami` (`orca_bot_id`), `mintHostTicket`,
//      `readHealth`, optional `--verify` non-destructive wake check (never claims `Wake verified`
//      without actual proof), and `handbackEnabled(agent)` (`Task handback: off (wake-only pairing)`
//      when false, pointing to `/settings/host-handback/<company>` + explicit `flight_control = 1`).

import fs from "node:fs";
import path from "node:path";
import { configHome, writeConfigFile } from "../config-file.mjs";
import { configLocation, loadConfigOrNull } from "./cli-config.mjs";
import { createHostKey, keyFileProblem, publicKeyX } from "./hostkey.mjs";
import { findOtherServers, installService, lingerNote, serviceStatus, notOrca } from "./service-install.mjs";
import { SWITCH_REFUSAL } from "./switch.mjs";
import { buildConfig, DEFAULT_API, DEFAULT_TENANT, listBots, MANAGED_BY, plain, slug } from "./init.mjs";
import { loadHostKey, mintHostTicket, MAX_AGENTS_PER_CHANNEL } from "../channel.mjs";
import {
  handbackEnabled,
  mupotOrigin,
  orcaBotIdOf,
  waitingWords,
  whoamiByKey,
} from "../host-identity.mjs";
import {
  MAX_BOTS,
  acceptUrl,
  approvalNote,
  computerCode,
  requestApproval,
  waitingWordsFor,
} from "../approval-link.mjs";
import { adoptRenamed, aroundKept, keptAsItWas, keptSeats, matchGrants, holds, reservedBotIds, sharesPot, leftOutStopped, stoppedSeatBotIds, stoppedSeats, switchedOffBotIds, switchedOffLine, unwokenSeats } from "../grant-seats.mjs";
import { readHealth, lastReceipts } from "../health.mjs";
import { discoverableBots } from "../grant-watch.mjs";
import { inspectServeLock, serveMode } from "../serve-lock.mjs";
import { STATE_DIR } from "../state.mjs";
import { MIN_NODE_MAJOR } from "../node-version.mjs";

const TENANT_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
const DEFAULT_WAIT_TIMEOUT_MS = 5 * 60_000;
const INTERACTIVE_WAIT_TIMEOUT_MS = 30 * 60_000; // signing in to mupot takes time
const STILL_WAITING_EVERY_MS = 60_000;
const SETTLE_MS = 3000; // one more look, for a decision that arrives in two answers
const POLL_DELAYS_MS = [2000, 3000, 5000];

const defaultSleep = (ms, signal) =>
  new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const done = () => {
      clearTimeout(t);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const t = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });

export function nodeMajor(version = process.version) {
  const m = /^v?(\d+)\./.exec(String(version ?? ""));
  return m ? Number(m[1]) : 0;
}

export function isHeadlessEnv({ env = process.env, platform = process.platform, interactive = false } = {}) {
  if (!interactive) return true;
  if (env.SSH_CONNECTION || env.SSH_CLIENT || env.SSH_TTY) return true;
  if (platform === "linux" && !env.DISPLAY && !env.WAYLAND_DISPLAY) return true;
  return false;
}

/** Open an already-verified https approval URL in the local browser without invoking a shell. */
export async function openVerifiedUrl(url, { platform = process.platform, run } = {}) {
  if (typeof url !== "string" || !url.startsWith("https://") || url.includes("?") || url.includes("#") || /\s/.test(url)) {
    return { ok: false, reason: "invalid_url" };
  }
  const cmd = platform === "darwin" ? "open" : platform === "linux" ? "xdg-open" : null;
  if (!cmd || typeof run !== "function") return { ok: false, reason: "unsupported_platform" };
  try {
    const r = await run(cmd, [url], { timeoutMs: 10_000 });
    return { ok: Boolean(r?.ok), reason: r?.ok ? null : `exit_${r?.code ?? "err"}` };
  } catch {
    return { ok: false, reason: "exec_error" };
  }
}

function existingManaged(config, host) {
  return (config?.fleets ?? []).find((f) => f.managed_by === MANAGED_BY && (!f.host || f.host === host)) ?? null;
}

/**
 * Validate `mupot_api_url` and `mupot_tenant` types on a parsed config object before normalizing
 * or comparing strings, failing closed cleanly on malformed non-string values.
 */
export function inspectConfigPot(cfg) {
  if (!cfg) return { ok: true, api: null, tenant: null };
  if (cfg.mupot_api_url !== undefined && typeof cfg.mupot_api_url !== "string") {
    return { ok: false, field: "mupot_api_url" };
  }
  if (cfg.mupot_tenant !== undefined && typeof cfg.mupot_tenant !== "string") {
    return { ok: false, field: "mupot_tenant" };
  }
  const api = cfg.mupot_api_url ? cfg.mupot_api_url.replace(/\/+$/, "") : null;
  const tenant = cfg.mupot_tenant || null;
  return { ok: true, api, tenant };
}

/**
 * Re-read `fleets.json` immediately before persisting paired seats, comparing against the original
 * pre-wait config snapshot (`initialConfig`) rather than the requested `--url`/`--tenant`.
 * Preserves concurrent `enabled: false` seat opt-outs and compatible non-managed fleets while
 * failing closed on corrupt JSON, malformed non-string pot fields, or concurrent repointing.
 */
export function recheckConfigBeforeSave({
  deps,
  initialConfig,
  api,
  tenant,
  host,
  keyFile = null,
  disallowHeadlessSwitch = false,
}) {
  const freshLoaded = loadConfigOrNull(deps);
  if (freshLoaded.error) {
    return {
      ok: false,
      code: "config_unreadable",
      what: `Your config ${freshLoaded.file} cannot be read: ${freshLoaded.error.message}`,
      todo: freshLoaded.error.next ?? `Fix ${freshLoaded.file} or move it aside, then run \`seatlink connect\` again.`,
      who: "you",
    };
  }
  const freshOld = freshLoaded.config;
  const freshPot = inspectConfigPot(freshOld);
  if (!freshPot.ok) {
    return {
      ok: false,
      code: "config_unreadable",
      what: `Your config ${freshLoaded.file} cannot be read: ${freshPot.field} must be a string.`,
      todo: `Fix ${freshLoaded.file} or move it aside, then run \`seatlink connect\` again.`,
      who: "you",
    };
  }
  const initPot = inspectConfigPot(initialConfig);
  const initPrev = existingManaged(initialConfig, host);
  const freshPrev = existingManaged(freshOld, host);

  if (freshOld) {
    const potRepointed = initialConfig
      ? (freshPot.api !== initPot.api || freshPot.tenant !== initPot.tenant)
      : ((freshPot.api !== null && freshPot.api !== api) || (freshPot.tenant !== null && freshPot.tenant !== tenant));
    if (potRepointed) {
      return {
        ok: false,
        code: "config_changed",
        what: `Your config ${freshLoaded.file} changed to ${freshPot.api ?? DEFAULT_API} (tenant "${freshPot.tenant ?? "?"}") while waiting for approval.`,
        todo: "Review your config file and run `seatlink connect` again.",
        who: "you",
      };
    }
    const freshOthersExist = (freshOld.fleets ?? []).some((f) => sharesPot(f, host));
    if (freshOthersExist && ((freshPot.api && freshPot.api !== api) || (freshPot.tenant && freshPot.tenant !== tenant))) {
      return {
        ok: false,
        code: "multi_pot_conflict",
        what: `Your config's other fleets use ${freshPot.api ?? DEFAULT_API} (tenant "${freshPot.tenant ?? "?"}"), and one config file serves one mupot.`,
        todo: "Keep the same --url and --tenant, or set ORCA_SEATLINK_CONFIG to a separate file.",
        who: "you",
      };
    }
    const expectedKeyFile = initPrev?.host_key_file ?? keyFile ?? null;
    if (freshPrev?.host_key_file && expectedKeyFile && freshPrev.host_key_file !== expectedKeyFile) {
      return {
        ok: false,
        code: "config_changed",
        what: `Your config ${freshLoaded.file} changed its managed host key while waiting for approval.`,
        todo: "Review your config file and run `seatlink connect` again.",
        who: "you",
      };
    }
    if (disallowHeadlessSwitch && serveMode(freshOld) === "launchd") {
      return {
        ok: false,
        code: "config_changed",
        what: `Your config ${freshLoaded.file} switched to background service mode ("serve": "${freshOld.serve}") concurrently.`,
        todo: "Keep only one server (let the background service serve this host, or switch back to plugin mode) and try again.",
        who: "you",
      };
    }
  }
  return { ok: true, file: freshLoaded.file, config: freshOld, prev: freshPrev };
}

function seatIndex(config, host) {
  const prev = existingManaged(config, host);
  const prevSeats = (prev?.seats || []).filter((s) => s.enabled !== false);
  const disabledSeats = (prev?.seats || []).filter((s) => s && s.enabled === false);
  const disabledBotIds = new Set(disabledSeats.map((s) => s.bot_id).filter(Boolean));
  const disabledAgentIds = new Set(
    disabledSeats.map((s) => (typeof s.mupot_agent_id === "string" ? s.mupot_agent_id.toLowerCase() : "")).filter(Boolean),
  );
  const keep = new Map(prevSeats.map((s) => [s.mupot_agent_id, s.bot_id]));
  const botByAgent = new Map();
  for (const f of config?.fleets ?? []) {
    if (f.host && f.host !== host) continue;
    for (const s of f.seats || []) {
      if (s?.mupot_agent_id && s?.bot_id) botByAgent.set(s.mupot_agent_id.toLowerCase(), s.bot_id);
    }
  }
  for (const s of prev?.stopped_seats || []) if (s?.agent_id && s?.bot_id) botByAgent.set(s.agent_id.toLowerCase(), s.bot_id);
  return { prev, prevSeats, disabledSeats, disabledBotIds, disabledAgentIds, keep, botByAgent };
}

/**
 * Match granted agents for the managed fleet while preserving any locally disabled (`enabled: false`)
 * seats from the existing managed fleet and excluding them from automatic activation/wake claims.
 */
export function resolveManagedFleetSeats({ oldConfig, host, granted, stopped, listedBots }) {
  const allGranted = granted ?? [];
  const manualAgents = new Map();
  for (const f of (oldConfig?.fleets ?? []).filter((x) => x.managed_by !== MANAGED_BY && holds(x) && (!x.host || x.host === host))) {
    for (const st of f.seats || []) if (st.enabled !== false) manualAgents.set(st.mupot_agent_id, f.name);
  }
  const { prev, disabledSeats, disabledBotIds, disabledAgentIds, keep } = seatIndex(oldConfig, host);
  const reserved = reservedBotIds(oldConfig, host, { exceptManaged: true });
  const stoppedAgents = new Set((stopped ?? []).map((s) => s.agent_id.toLowerCase()));

  // Seats that stand are kept as they are; only what is left is matched.
  const kept = keptSeats(oldConfig, { host, granted, stopped, bots: listedBots }).map((s) => {
    const bot = listedBots.find((b) => b.id === s.bot_id);
    const agent = allGranted.find((g) => g.agent_id.toLowerCase() === s.mupot_agent_id.toLowerCase())?.agent_id ?? s.mupot_agent_id;
    return { name: bot?.name ?? s.bot_name ?? s.seat, bot_id: s.bot_id, harness: bot?.agent ?? s.harness, agent_id: agent, seat: s };
  });
  const eligibleGranted = allGranted.filter((a) => {
    if (manualAgents.has(a.agent_id) || stoppedAgents.has(a.agent_id.toLowerCase())) return false;
    if (disabledAgentIds.has(a.agent_id.toLowerCase())) return false;
    const bid = orcaBotIdOf(a);
    if (bid && disabledBotIds.has(bid)) return false;
    return true;
  });
  const localBots = listedBots.filter((b) => !reserved.has(b.id) && !disabledBotIds.has(b.id));
  const rest = aroundKept(kept, { granted: granted && eligibleGranted, bots: localBots, off: switchedOffBotIds(oldConfig, host) });
  const found = matchGrants(rest.granted, rest.bots, { keep });
  const matched = {
    matched: found.matched,
    ambiguous: found.ambiguous.filter((a) => !rest.explained(a.agent)),
    unmatched: found.unmatched.filter((a) => !rest.explained(a)),
  };
  const byAgentId = new Map(allGranted.map((g) => [g.agent_id, g]));
  const bots = [
    ...kept,
    ...matched.matched.map(({ agent, bot }) => ({ name: bot.name, bot_id: bot.id, harness: bot.agent, agent_id: agent.agent_id })),
  ];
  return { prev, bots, disabledSeats, matched, byAgentId, unclear: rest.unclear };
}

/**
 * Fail-closed check before writing or switching into Orca plugin mode: refuses whenever a live
 * non-plugin `serve.lock`, a foreign/unknown/running/enabled background service, or any other
 * background seatlink server (`findOtherServers`) is present.
 */
export async function checkPluginModeBlockers({ deps, stateDir, now = Date.now, checkLock = inspectServeLock }) {
  const lockFile = path.join(stateDir, "serve.lock");
  const lockState = checkLock({ file: lockFile, now });
  if (lockState.held && lockState.holder?.role !== "orca-plugin") {
    return {
      blocked: true,
      code: "serve_lock_held",
      what: `A background seatlink service (${lockState.holder?.role ?? "headless"} pid ${lockState.holder?.pid ?? "?"}) currently holds ${lockFile}. Two servers would wake each bot twice.`,
      todo: "Stop and remove the background service first (`seatlink service uninstall`), then run `seatlink connect --plugin` again.",
      who: "you",
    };
  }
  const st = await (deps.serviceStatus ?? serviceStatus)(deps);
  if (st.installed && !st.owned) {
    return {
      blocked: true,
      code: "foreign_service",
      what: `${st.file} exists, but \`seatlink service install\` did not write it, so seatlink cannot confirm it is stopped.`,
      todo: "Stop and remove that background service yourself before using plugin mode.",
      who: "you",
    };
  }
  if (st.state === "unknown" || (st.installed && st.state === "stopped" && st.enabled === null)) {
    return {
      blocked: true,
      code: "service_state_unknown",
      what: `The background service state is unknown (${st.detail ?? "unconfirmed"}). Plugin mode refuses to switch while another server may run.`,
      todo: "Check `seatlink service status`, stop and disable the background service, then try again.",
      who: "you",
    };
  }
  if (st.running || st.enabled === true) {
    return {
      blocked: true,
      code: "headless_running",
      what: `The background service is currently ${st.running ? `running (pid ${st.pid ?? "?"})` : "enabled at login"}. Plugin mode cannot run beside it.`,
      todo: "Run `seatlink service uninstall` and the commands it prints first, then try again.",
      who: "you",
    };
  }
  const others = await (deps.findOtherServers ?? findOtherServers)({ ...deps, ownPid: st.owned ? st.pid : null });
  if (others.length > 0) {
    const unknown = others.some((o) => o.startsWith("seatlink could not"));
    return {
      blocked: true,
      code: unknown ? "scan_unknown" : "other_server",
      what: unknown
        ? `Seatlink could not confirm whether another background seatlink is running (${others.join("; ")}).`
        : `Another background seatlink server is present (${others.join("; ")}). Plugin mode cannot run beside it.`,
      todo: unknown
        ? "Fix what could not be checked (or verify by hand that no background seatlink runs), then try again."
        : "Stop and remove that background service yourself first, then try again.",
      who: "you",
    };
  }
  return { blocked: false };
}

/**
 * Local non-paused bots absent from both `whoami.granted` (matched by `orca_bot_id` first, legacy
 * fallback only when `orca_bot_id` is null) and `whoami.stopped` (by `orca_bot_id` first, then
 * `agent_id` via existing config seats).
 */
export function unapprovedLocalBots({ lookup, listedBots, oldConfig, host, refusals = new Map() }) {
  const off = switchedOffBotIds(oldConfig, host);
  const active = listedBots.filter((b) => !b.paused);
  if (!lookup?.ok) {
    const on = listedBots.filter((b) => !off.has(b.id));
    const running = on.filter((b) => !b.paused);
    return running.length ? running : on;
  }

  const { disabledBotIds: rawDisabledBotIds, disabledAgentIds, keep, botByAgent } = seatIndex(oldConfig, host);
  const disabledBotIds = new Set(rawDisabledBotIds);
  const reserved = reservedBotIds(oldConfig, host, { exceptManaged: true });
  const allGranted = lookup.granted ?? [];
  const disabledGranted = [];
  const granted = [];
  for (const g of allGranted) {
    if (disabledAgentIds.has(g.agent_id.toLowerCase())) {
      disabledGranted.push(g);
      const bid = orcaBotIdOf(g);
      if (bid) disabledBotIds.add(bid);
    } else {
      granted.push(g);
    }
  }
  if (disabledGranted.length) {
    const dm = matchGrants(disabledGranted, listedBots.filter((b) => !reserved.has(b.id)), { keep });
    for (const { bot } of dm.matched) disabledBotIds.add(bot.id);
  }
  const stopped = lookup.stopped ?? [];

  const grantedBotIds = new Set();
  for (const g of granted) {
    const bid = orcaBotIdOf(g);
    if (bid) grantedBotIds.add(bid);
  }
  // Legacy unbound grants (orca_bot_id == null) match via matchGrants; bound grants never fall back.
  const localFree = listedBots.filter((b) => !reserved.has(b.id) && !disabledBotIds.has(b.id));
  const m = matchGrants(granted, localFree, { keep });
  for (const { bot } of m.matched) grantedBotIds.add(bot.id);
  for (const a of m.ambiguous) {
    if (a.boundConflict) grantedBotIds.add(a.boundConflict);
  }

  // A bot whose seat stands, or that a granted agent fits without saying which, needs no approval.
  for (const s of keptSeats(oldConfig, { host, granted: lookup.granted, stopped, bots: listedBots })) grantedBotIds.add(s.bot_id);
  for (const g of granted) {
    // One agent at a time: a bot two approved agents fit is approved too.
    const one = matchGrants([g], localFree);
    for (const { bot } of one.matched) grantedBotIds.add(bot.id);
    for (const a of one.ambiguous) if (!a.labelMissing) for (const b of a.choices) grantedBotIds.add(b.id);
  }

  const stoppedBotIds = stoppedSeatBotIds(oldConfig, { host, granted: lookup.granted });
  for (const s of stopped) {
    const bid = orcaBotIdOf(s);
    if (bid) stoppedBotIds.add(bid);
    const aid = typeof s?.agent_id === "string" ? s.agent_id.toLowerCase() : "";
    if (aid && botByAgent.has(aid)) stoppedBotIds.add(botByAgent.get(aid));
  }

  // mupot's channel answer for a seat that is in the config decides over the rest: not_granted is not
  // woken yet, so it is asked for; held by another computer or revoked, it is not.
  const seatBots = (...why) => new Set(seatsRefused(oldConfig, { host, lookup, refusals }, ...why).map((s) => s.bot_id));
  const unwoken = seatBots("not_granted");
  const never = seatBots("held_by_other_host", "grant_revoked");
  return active.filter((b) => !stoppedBotIds.has(b.id) && !never.has(b.id) && (unwoken.has(b.id) || (!off.has(b.id) && !reserved.has(b.id) && !disabledBotIds.has(b.id) && !grantedBotIds.has(b.id))));
}

/** The seats of the config that are not woken yet because of one of these answers of mupot's channel. */
export function seatsRefused(config, { host, lookup, refusals }, ...why) {
  const refused = [...refusals].filter(([, reason]) => why.includes(reason)).map(([agent]) => agent);
  return unwokenSeats(config, { host, granted: lookup.granted, stopped: lookup.stopped, refused });
}

// mupot's list says which agents this computer may wake, not why another is left out. The channel does:
// ask it for the seats of the config that are not listed. No answer: nothing is known about them.
async function seatRefusals({ config, host, lookup, api, tenant, key, fetchImpl }) {
  const every = (config?.fleets ?? []).flatMap((f) => (f.seats || []).map((s) => s.mupot_agent_id));
  const agents = [...new Set(unwokenSeats(config, { host, granted: lookup.granted, stopped: lookup.stopped, refused: every }).map((s) => s.mupot_agent_id))].slice(0, MAX_AGENTS_PER_CHANNEL);
  if (!agents.length) return new Map();
  const t = await mintHostTicket({ api, tenant, hostAgentId: lookup.hostAgentId, key, agents, fetchImpl });
  // "unknown": mupot could not be asked, so nothing is taken out of the config for it.
  if (!t.ok) return new Map(agents.map((a) => [a, t.reason === "not_granted" ? "not_granted" : "unknown"]));
  return new Map(t.refused.map((r) => [r.agent, r.reason]));
}

const inWords = (names) => names.join(", ");
const listWith = (names, word) => (names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} ${word} ${names.at(-1)}`);
const untilWords = (ms) => `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;

const VERIFY_WAIT_MS = 30_000;
const STARTING_WAIT_MS = 10_000;

// What the service's own report says of a bot's stream: "open", "failed" (weld, refused, taken
// away), or "starting" (anything else, also nothing said yet).
const streamState = (transport) => (transport === "open" ? "open" : transport === "removed" || /^(weld|refused):/.test(transport ?? "") ? "failed" : "starting");

/** What connect prints for one approved bot: ready, or what is missing and who does it. */
function botLine(b, { plugin, serviceRunning, paused, watched }) {
  const not = (words, more) => ({ ready: false, text: `${b.name}: ${words}`, ...more });
  const stream = streamState(b.transport);
  const failed = `not ready, the stream to mupot failed (${b.transport}). \`seatlink doctor\` says why and what to do.`;
  if (paused) return not("not ready, it is paused in Orca. Unpause it there.");
  if (b.ticket_ok === false && b.ticket_refused) return not("not ready, mupot does not let this computer wake it. `seatlink doctor` says why and what to do.");
  if (b.ticket_ok !== true) return not("approved, but mupot could not be asked just now. Run `seatlink doctor` in a minute.");
  if (watched) return not("watched only (mode in fleets.json), mail does not wake it");
  if (plugin) return stream === "failed" ? not(failed) : { ready: true, text: `${b.name}: ready, mail wakes it once the Orca plugin is added` };
  if (!serviceRunning) return not("not ready, the background service is not running. Run `seatlink doctor`.");
  if (stream === "failed") return not(failed);
  if (stream === "starting") return not("approved; it starts in a moment. `seatlink doctor` shows when it is ready.", { starting: true });
  return { ready: true, text: `${b.name}: ready, mail wakes it from now on` };
}

/** How each bot was matched and reached: for --verbose and the log, not for the person. */
function writeDetails(stateDir, lines, now) {
  try {
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    fs.appendFileSync(path.join(stateDir, "seatlink.log"), lines.map((l) => `[${new Date(now()).toISOString()}] connect: ${l}\n`).join(""), { mode: 0o600 });
  } catch {
    // the log is a convenience; connect does not fail over it
  }
}

/** The one line about bots the person's decision left out. `asksAgain`: the service will ask by itself. */
function notApprovedLine(names, { wakesSome, plugin, asksAgain = false }) {
  const one = names.length === 1;
  const has = one ? `${names[0]} has an agent of the same name in mupot` : "they have agents of the same names in mupot";
  const next = `run \`seatlink connect${plugin ? " --plugin" : ""}\` again`;
  return `Not approved: ${inWords(names)}. ${wakesSome ? "" : "Seatlink wakes no bot yet. "}When ${has}, ${next}${asksAgain ? `; seatlink also asks for ${one ? "it" : "them"} again by itself` : ""}.`;
}

/**
 * For an approved computer with the background service. `pickedUp`: the service runs and matches
 * bots by name (no grant_reload, which needs mupot to name the bot), so nothing more is typed.
 */
export function approveHereLine({ pickedUp }) {
  const then = pickedUp ? "From then on Seatlink wakes them; you do not have to run this again." : "Run `seatlink doctor` afterwards to see whether they are woken.";
  return `Approve the new bots here (each needs an agent of the same name in mupot). ${then}`;
}

function verifyApprovalResponse(approval, localCode, api) {
  if (!approval?.ok) return approval;
  if (approval.code !== localCode) return { ok: false, reason: "code_mismatch", retry: false };
  const expectedPath = `/computers/approve/${approval.requestId}`;
  const cleanUrl = acceptUrl(approval.url, expectedPath, api);
  if (!cleanUrl || cleanUrl !== approval.url) return { ok: false, reason: "malformed", retry: true };
  return { ...approval, url: cleanUrl };
}

export function handbackGuidance(api) {
  return `Task handback: off (wake-only pairing). To turn it on, a company owner allows it in mupot's settings at ${api} and upgrades this computer's grant with flight_control = 1 (via seat_event_grant).`;
}

/**
 * Shared safe pairing step (Phases 1-3) usable by both `seatlink connect` and the Orca plugin's
 * `Mupot Seatlink: Connect this computer` command. Never reads bot tokens, never prints private
 * keys, pins HTTPS `mupotOrigin`, verifies `code === localCode` and strict no-query `acceptUrl`.
 */
export async function preparePairing(opts, deps) {
  const version = deps.nodeVersion ?? process.version;
  if (nodeMajor(version) < MIN_NODE_MAJOR) {
    return {
      ok: false,
      phase: "detect",
      code: "node_too_old",
      what: `Seatlink needs Node ${MIN_NODE_MAJOR} or later (this is ${version}).`,
      todo: `Install Node ${MIN_NODE_MAJOR}+ and run \`seatlink connect\` again.`,
      who: "you",
    };
  }

  const loc = configLocation(deps);
  const loaded = loadConfigOrNull(deps);
  if (loaded.error) {
    return {
      ok: false,
      phase: "detect",
      code: "config_unreadable",
      what: `Your config ${loaded.file} cannot be read: ${loaded.error.message}`,
      todo: loaded.error.next ?? `Fix ${loaded.file} or move it aside, then run \`seatlink connect\` again.`,
      who: "you",
    };
  }
  let old = loaded.config;
  const oldPot = inspectConfigPot(old);
  if (!oldPot.ok) {
    return {
      ok: false,
      phase: "detect",
      code: "config_unreadable",
      what: `Your config ${loaded.file} cannot be read: ${oldPot.field} must be a string.`,
      todo: `Fix ${loaded.file} or move it aside, then run \`seatlink connect\` again.`,
      who: "you",
    };
  }
  const host = plain(deps.hostName);
  if (!host) {
    return {
      ok: false,
      phase: "detect",
      code: "no_host",
      what: "Seatlink could not read this computer's name.",
      todo: "Set ORCA_SEATLINK_HOST to a short name for this computer, then run `seatlink connect` again.",
      who: "you",
    };
  }

  const urlInput = opts?.url !== undefined ? opts.url : (old?.mupot_api_url ?? DEFAULT_API);
  const rawUrl = typeof urlInput === "string" ? urlInput.replace(/\/+$/, "") : "";
  const api = mupotOrigin(rawUrl);
  if (!api) {
    return {
      ok: false,
      phase: "detect",
      code: "bad_address",
      what: `"${plain(rawUrl, 200)}" is not a plain https mupot address (https, default port, no user name, no path, no query).`,
      todo: "Pass `--url https://mupot.mumega.com` (or your pot's plain https origin).",
      who: "you",
    };
  }
  const tenantInput = opts?.tenant !== undefined ? opts.tenant : (old?.mupot_tenant ?? DEFAULT_TENANT);
  const tenant = typeof tenantInput === "string" ? tenantInput : "";
  if (!TENANT_RE.test(tenant)) {
    return {
      ok: false,
      phase: "detect",
      code: "bad_tenant",
      what: `"${plain(tenant, 80)}" is not a valid pot tenant slug.`,
      todo: "Pass `--tenant mumega` (the pot tenant slug, not a company slug).",
      who: "you",
    };
  }

  const othersExist = (old?.fleets ?? []).some((f) => sharesPot(f, host));
  if (othersExist && ((oldPot.api && oldPot.api !== api) || (oldPot.tenant && oldPot.tenant !== tenant))) {
    return {
      ok: false,
      phase: "detect",
      code: "multi_pot_conflict",
      what: `Your config's other fleets use ${oldPot.api ?? DEFAULT_API} (tenant "${oldPot.tenant ?? "?"}"), and one config file serves one mupot.`,
      todo: "Keep the same --url and --tenant, or set ORCA_SEATLINK_CONFIG to a separate file.",
      who: "you",
    };
  }

  // Phase 1: Orca CLI & local bots — never make a network call when Orca is closed or has 0 bots.
  const listed = await listBots(deps);
  if (!listed.ok || !listed.bots.length) {
    return {
      ok: false,
      phase: "detect",
      code: !listed.ok ? listed.reason : "no_bots",
      what: !listed.ok
        ? (listed.reason === "orca_missing" ? `The \`orca\` command was not found.${notOrca(listed.other)}` : "Orca is not running or could not list your bots.")
        : "Orca has no bots on this computer yet.",
      todo: !listed.ok && listed.reason === "orca_missing"
        ? "Run this again in a terminal inside Orca, where `orca` works."
        : "Open Orca and create a bot, then run `seatlink connect` again.",
      who: "you",
    };
  }

  // Phase 2: Local 0600 Ed25519 host key + computer code.
  let prev = existingManaged(old, host);
  const elsewhere = (old?.fleets ?? []).find((f) => f.managed_by === MANAGED_BY && f.host_key_file && fs.existsSync(f.host_key_file));
  const keyFile = prev?.host_key_file || elsewhere?.host_key_file || path.join(configHome(deps.env, deps.home), "host-key.jwk");
  let x;
  let keyCreated = false;
  const problem = keyFileProblem(keyFile, { uid: deps.uid });
  if (problem === null) {
    x = publicKeyX(keyFile);
  } else if (problem === "missing") {
    try {
      x = createHostKey(keyFile);
      keyCreated = true;
    } catch (e) {
      return {
        ok: false,
        phase: "key",
        code: "key_create_failed",
        what: `Seatlink could not create the host key ${keyFile}: ${e.message}`,
        todo: "Use a folder you own (the default is ~/.config/orca-seatlink) and run `seatlink connect` again.",
        who: "you",
      };
    }
  } else {
    return {
      ok: false,
      phase: "key",
      code: "key_invalid",
      what: `The host key ${keyFile} is ${problem}.`,
      todo: problem.startsWith("readable by others")
        ? `Run: chmod 600 ${keyFile}`
        : "Move the key file aside and run `seatlink connect` again to create a new key.",
      who: "you",
    };
  }
  const key = loadHostKey(keyFile);
  if (!key || !x) {
    return {
      ok: false,
      phase: "key",
      code: "key_unreadable",
      what: `Seatlink could not load the host key ${keyFile}.`,
      todo: "Check file permissions (mode 600) or move it aside and run `seatlink connect` again.",
      who: "you",
    };
  }
  const localCode = computerCode(tenant, x);

  // Phase 3: Signed whoamiByKey (pinned origin, exact tenant, redirect: "manual").
  const fetchImpl = deps.fetchImpl ?? fetch;
  let lookup = await whoamiByKey({ api, tenant, key, fetchImpl });
  if (!lookup.ok && lookup.reason !== "not_enrolled") {
    const w = waitingWords(lookup.reason, x);
    return { ok: false, phase: "approval", code: lookup.reason, ...w, api, tenant, host, computerCode: localCode };
  }

  old = adoptRenamed(old, { host, hostAgentId: lookup.hostAgentId });
  prev = existingManaged(old, host);
  const refusals = lookup.ok && Array.isArray(lookup.granted) ? await seatRefusals({ config: old, host, lookup, api, tenant, key, fetchImpl }) : new Map();
  let pendingBots = unapprovedLocalBots({ lookup, listedBots: listed.bots, oldConfig: old, host, refusals });
  let approval = null;
  let addBotsNote = null;
  let requestFailed = null; // why mupot could not be asked, on a computer that goes on without it

  if (!lookup.ok || pendingBots.length > 0) {
    // A bot with a seat is asked for with that seat's agent, so the seat is the one that wakes.
    const seatAgents = new Map((lookup.ok ? seatsRefused(old, { host, lookup, refusals }, "not_granted") : []).map((s) => [s.bot_id, s.mupot_agent_id]));
    const specs = pendingBots.map((b) => ({ name: b.name, agent_id: seatAgents.get(b.id) ?? null, orca_bot_id: b.id }));
    const rawApproval = await requestApproval({ api, tenant, key, computer: host, bots: specs, fetchImpl });
    approval = verifyApprovalResponse(rawApproval, localCode, api);

    if (!lookup.ok && !approval.ok && approval.reason === "already_enrolled") {
      // Approved in the meantime? Re-check whoami once.
      const recheck = await whoamiByKey({ api, tenant, key, fetchImpl });
      if (recheck.ok) {
        lookup = recheck;
        pendingBots = unapprovedLocalBots({ lookup, listedBots: listed.bots, oldConfig: old, host });
        approval = null;
      }
    }

    if (approval?.reason === "no_bots_to_add" && lookup.ok && Array.isArray(lookup.granted)) {
      // Allowed a moment ago, on the bot's page? Look once more before saying anything.
      const recheck = await whoamiByKey({ api, tenant, key, fetchImpl });
      if (recheck.ok && Array.isArray(recheck.granted)) {
        lookup = recheck;
        pendingBots = unapprovedLocalBots({ lookup, listedBots: listed.bots, oldConfig: old, host, refusals });
      }
      // mupot's no for these bots takes nothing away from the ones that are woken.
      if (pendingBots.length) addBotsNote = `mupot will not take a request for: ${pendingBots.map((b) => b.name).join(", ")}. It has each as approved already, or as stopped by a person; a stopped one can be allowed again on its agent's page in mupot.`;
      approval = null;
    }
    if (approval && !approval.ok) {
      // An approved computer loses nothing by going on with what it already may wake. A code that
      // does not match is not a request that merely failed.
      if (lookup.ok && Array.isArray(lookup.granted) && approval.reason !== "code_mismatch") {
        const names = pendingBots.map((b) => b.name).join(", ");
        addBotsNote = approval.reason === "already_enrolled"
          ? `This mupot does not accept add-bot approval links yet (409 already_enrolled) for: ${names}. Ask your admin to grant them, or proceed with already-approved bots.`
          : `Could not ask mupot to approve: ${names}. ${approvalNote(approval, { keyFile })} Seatlink goes on with the bots approved so far. Connect again later to ask.`;
        requestFailed = approval.reason;
        approval = null;
      } else {
        const w = waitingWordsFor("not_enrolled", x, approval, { keyFile });
        return {
          ok: false,
          phase: "approval",
          code: approval.reason,
          what: w.mismatch ? w.what : (approvalNote(approval, { keyFile }) ?? w.what),
          todo: w.todo,
          who: w.who ?? "you",
          api,
          tenant,
          host,
          computerCode: localCode,
        };
      }
    }
  }

  return {
    ok: true,
    api,
    tenant,
    host,
    loc,
    old,
    prev,
    listed,
    keyFile,
    keyCreated,
    key,
    x,
    localCode,
    lookup,
    pendingBots,
    refusals,
    approval,
    addBotsNote,
    requestFailed,
  };
}

export async function connect(opts = {}, deps) {
  const { io } = deps;
  const jsonMode = opts.json === true;
  let openRequest = null; // the link that is open, also on a later failure in --json
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? defaultSleep;
  const stateDir = deps.stateDir ?? STATE_DIR;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const openUrl = deps.openBrowser ?? ((url) => openVerifiedUrl(url, { platform: deps.platform, run: deps.run }));
  const checkLock = deps.inspectServeLock ?? ((args) => inspectServeLock(args));

  const emitJson = (payload) => {
    io.say(JSON.stringify(payload, null, 2));
  };
  const failOut = (code, phase, info, extra = {}) => {
    if (jsonMode) {
      emitJson({
        ok: false,
        phase,
        error: { code, what: info.what, todo: info.todo ?? null, who: info.who ?? "you" },
        ...(openRequest ? { approval: openRequest } : {}),
        ...extra,
      });
    } else {
      io.fail({ what: info.what, todo: info.todo, who: info.who ?? "you" });
    }
    return 1;
  };

  if (!jsonMode) {
    io.say("Seatlink connect");
  }

  // Phases 1-3: detect Orca + bots, ensure 0600 host key, whoami + v2 approval door.
  const prep = await preparePairing(opts, deps);
  if (!prep.ok) {
    return failOut(prep.code, prep.phase, prep, {
      ...(prep.api ? { api: prep.api } : {}),
      ...(prep.tenant ? { tenant: prep.tenant } : {}),
      ...(prep.host ? { host: prep.host } : {}),
      ...(prep.computerCode ? { computer_code: prep.computerCode } : {}),
    });
  }

  let { api, tenant, host, loc, old, prev, listed, keyFile, keyCreated, key, localCode, lookup, pendingBots, refusals, approval, addBotsNote, requestFailed } = prep;
  const initialOld = old;

  if (!jsonMode) {
    io.ok(`Orca detected (${listed.bots.length} bot${listed.bots.length === 1 ? "" : "s"}: ${listed.bots.map((b) => b.name).join(", ")}).`);
    io.ok(keyCreated ? `Created 0600 host key: ${keyFile}` : `Using existing 0600 host key: ${keyFile}`);
  }

  let openedBrowser = false;
  let approvalStatus = requestFailed ? "failed" : "not_needed";
  let notApproved = [];
  let approveHere = null; // bots to approve while the service already runs
  let leftOut = null; // bots the person's decision left out, said once the service is known

  if (approval?.ok) {
    approvalStatus = "pending";
    openRequest = { status: "pending", code: approval.code, url: approval.url, request_id: approval.requestId };
    if (!jsonMode) {
      io.say("");
      io.say(`  Open this link and approve ${host}:`);
      io.say(`  Code: ${approval.code}`);
      io.say(`  ${approval.url}`);
      if (approval.sent?.bots?.length) {
        io.note(`Requested bots: ${approval.sent.bots.join(", ")}${approval.sent.omitted ? ` (+${approval.sent.omitted} more after first 16)` : ""}`);
      }
    }

    const skipOpen = opts.noOpen === true || jsonMode || isHeadlessEnv({ env: deps.env, platform: deps.platform, interactive: io.interactive });
    if (!skipOpen) {
      const opened = await openUrl(approval.url);
      openedBrowser = opened.ok === true;
      if (!jsonMode) {
        if (openedBrowser) io.note("Opened approval page in your browser.");
        else io.note("Could not auto-open browser; open the link above manually.");
      }
    }

    if (opts.noWait === true) {
      const payload = {
        ok: true,
        phase: "approval",
        api,
        tenant,
        host,
        host_agent_id: lookup.ok ? lookup.hostAgentId : null,
        computer_code: localCode,
        mode: opts.plugin ? "plugin" : "headless",
        approval: {
          status: "pending",
          code: approval.code,
          url: approval.url,
          request_id: approval.requestId,
          expires_at: new Date(approval.expiresAt).toISOString(),
          sig_version: approval.sigVersion,
          opened_browser: openedBrowser,
        },
        bots: listed.bots.map((b) => ({
          name: b.name,
          orca_bot_id: b.id,
          agent_id: null,
          bound_by_orca_bot_id: false,
          status: b.paused ? "paused" : pendingBots.some((p) => p.id === b.id) ? "pending" : "approved",
          handback: "off",
        })),
      };
      if (jsonMode) emitJson(payload);
      else io.note("--no-wait set: exiting before approval completes. Re-run `seatlink connect` after tapping Approve.");
      return 0;
    }

    // An approved computer has nothing to wait for: the background service wakes what is saved now
    // and picks up a later approval by itself (watchGrants).
    if (!opts.plugin && lookup.ok && Array.isArray(lookup.granted)) {
      notApproved = pendingBots.map((b) => b.name);
      approveHere = pendingBots.filter((b) => !approval.sent?.botIds?.length || approval.sent.botIds.includes(b.id)).map((b) => b.name);
      const overflow = pendingBots.length - approveHere.length;
      if (overflow > 0 && !jsonMode) io.note(`${overflow} additional local bot${overflow === 1 ? "" : "s"} beyond the ${MAX_BOTS}-bot batch will be discovered automatically.`);
    } else {
      // The person's decision ends the wait, not the full list: a bot that cannot be approved must
      // not cost the others their wake. New computer: mupot says it is enrolled. Enrolled before: the
      // granted list grew, or a requested bot was stopped (it left the pending list).
      if (!jsonMode) io.say("  Waiting for approval...");
      const sentIds = Array.isArray(approval.sent?.botIds) && approval.sent.botIds.length
        ? new Set(approval.sent.botIds)
        : new Set(pendingBots.slice(0, MAX_BOTS).map((b) => b.id));
      const enrolledBefore = lookup.ok;
      const grantedBefore = new Set((lookup.granted ?? []).map((g) => g.agent_id));
      // --plugin on an approved computer: nothing picks an approval up later, so it waits, briefly.
      const interactive = io.interactive === true && !jsonMode && !enrolledBefore;
      const started = now();
      const deadline = Math.min(
        started + (deps.waitTimeoutMs ?? (interactive ? INTERACTIVE_WAIT_TIMEOUT_MS : DEFAULT_WAIT_TIMEOUT_MS)),
        approval.expiresAt,
      );
      let saidAt = started;
      let pollIndex = 0;
      let decided = false;
      const waiting = () => unapprovedLocalBots({ lookup, listedBots: listed.bots, oldConfig: old, host, refusals });
      // Ctrl-C ends the wait with a sentence. A second one stops the program as usual.
      const ctl = new AbortController();
      const onInterrupt = () => ctl.abort();
      if (!deps.signal) process.once("SIGINT", onInterrupt);
      const untrap = () => process.removeListener("SIGINT", onInterrupt);
      const signal = deps.signal ?? ctl.signal;
      while (!signal.aborted && now() < deadline) {
        const delay = POLL_DELAYS_MS[Math.min(pollIndex++, POLL_DELAYS_MS.length - 1)];
        await sleep(delay, signal);
        if (signal.aborted) break;
        const next = await whoamiByKey({ api, tenant, key, fetchImpl });
        if (!next.ok && next.retry === false) {
          untrap();
          const w = waitingWords(next.reason, prep.x);
          return failOut(next.reason, "approval", w, { api, tenant, host, computer_code: localCode });
        }
        if (next.ok) {
          lookup = next;
          pendingBots = waiting();
          // A mupot that sends no grant list has not said what was decided.
          if (Array.isArray(next.granted)) {
            const stillSent = pendingBots.filter((b) => sentIds.has(b.id)).length;
            decided = !enrolledBefore
              || next.granted.some((g) => !grantedBefore.has(g.agent_id))
              || stillSent < sentIds.size;
          }
          if (decided) break;
        }
        if (interactive && now() < deadline && now() - saidAt >= STILL_WAITING_EVERY_MS) {
          saidAt = now();
          io.say(`  Still waiting for approval (${Math.round((saidAt - started) / 60_000)} min). Press Ctrl-C to stop.`);
        }
      }
      if (decided && !signal.aborted && pendingBots.some((b) => sentIds.has(b.id))) {
        await sleep(SETTLE_MS, signal);
        if (!signal.aborted) {
          const next = await whoamiByKey({ api, tenant, key, fetchImpl });
          if (next.ok && Array.isArray(next.granted)) {
            lookup = next;
            pendingBots = waiting();
          }
        }
      }

      const stillOpen = { status: "pending", code: approval.code, url: approval.url, request_id: approval.requestId, opened_browser: openedBrowser };
      const identity = { api, tenant, host, computer_code: localCode };
      untrap();
      if (signal.aborted) {
        if (!jsonMode) {
          const good = approval.expiresAt > now() ? `; the link stays good until ${untilWords(approval.expiresAt)}` : "";
          io.say("");
          io.say(`Nothing was saved. Paste the same line or run \`seatlink connect${opts.plugin ? " --plugin" : ""}\` to go on${good}.`);
          return 1;
        }
        return failOut(
          "interrupted",
          "approval",
          { what: "Stopped before anything was saved.", todo: "Run `seatlink connect` again when you are ready.", who: "you" },
          { ...identity, approval: stillOpen },
        );
      }
      // A computer that was enrolled before loses nothing by saving what it already may wake.
      if (!decided && !(enrolledBefore && Array.isArray(lookup.granted))) {
        return failOut(
          "approval_timeout",
          "approval",
          {
            what: "Timed out waiting for approval on mupot.",
            todo: `Open ${approval.url} (Code: ${approval.code}), tap Approve, then run \`seatlink connect\` again.`,
            who: "you or the bot's owner",
          },
          { ...identity, approval: stillOpen },
        );
      }
      const left = pendingBots.filter((b) => sentIds.has(b.id)).map((b) => b.name);
      const overflow = pendingBots.length - left.length;
      notApproved = pendingBots.map((b) => b.name);
      // Enrolled before and nothing new granted: the answer was a stop.
      const onlyStopped = decided && enrolledBefore && !lookup.granted.some((g) => !grantedBefore.has(g.agent_id));
      if (decided) approvalStatus = onlyStopped ? "stopped" : "approved";
      if (!jsonMode) {
        if (decided) {
          if (onlyStopped) io.note("A requested bot was stopped on mupot. Nothing new was approved.");
          else io.ok("Approved by mupot.");
          if (left.length) leftOut = { names: left, ids: pendingBots.filter((b) => sentIds.has(b.id)).map((b) => b.id) };
        } else {
          io.note(`The request for ${inWords(left)} is still open: ${approval.url} (Code: ${approval.code}). Saving what this computer may already wake. After you approve, run \`seatlink connect --plugin\` again.`);
        }
        if (overflow > 0) {
          io.note(
            opts.plugin
              ? `${overflow} additional local bot${overflow === 1 ? "" : "s"} beyond the ${MAX_BOTS}-bot batch still need approval. Run \`seatlink connect --plugin\` again to approve the rest.`
              : `${overflow} additional local bot${overflow === 1 ? "" : "s"} beyond the ${MAX_BOTS}-bot batch will be discovered automatically.`,
          );
        }
      }
    }
  } else if (addBotsNote) {
    notApproved = pendingBots.map((b) => b.name);
    if (!jsonMode) io.note(addBotsNote);
  }

  // Re-read the current config file from disk right before committing Phase 4, comparing against
  // the original pre-wait snapshot so deliberate --url/--tenant switches succeed when on-disk
  // config stayed unchanged, concurrent `enabled: false` opt-outs and non-managed fleets are
  // preserved, and corrupt/malformed or genuinely repointed config fails closed.
  const fresh = recheckConfigBeforeSave({ deps, initialConfig: initialOld, api, tenant, host, keyFile });
  if (!fresh.ok) {
    return failOut(
      fresh.code,
      "config",
      fresh,
      { api, tenant, host, host_agent_id: lookup.hostAgentId, computer_code: localCode },
    );
  }
  old = adoptRenamed(fresh.config, { host, hostAgentId: lookup.hostAgentId });
  prev = existingManaged(old, host);

  const stopped = stoppedSeats(old, { host, granted: lookup.granted, stopped: lookup.stopped });

  // Phase 4: Match granted bots (preserving locally disabled seats), enforce single-server invariant,
  // write fleets.json, install/verify service (or --plugin).
  const hostId = lookup.hostAgentId;
  const { bots, disabledSeats, matched, byAgentId, unclear } = resolveManagedFleetSeats({
    oldConfig: old,
    host,
    granted: lookup.granted,
    stopped: lookup.stopped,
    listedBots: listed.bots,
  });

  if (!jsonMode) {
    if (disabledSeats.length > 0) {
      io.note(`Kept ${disabledSeats.length} locally disabled seat${disabledSeats.length === 1 ? "" : "s"} (enabled: false).`);
    }
    for (const k of unclear) io.note(keptAsItWas(k.name));
    const offLine = switchedOffLine(old, { host, bots: listed.bots });
    if (offLine) io.note(offLine);
    for (const l of leftOutStopped(old, { host, granted: lookup.granted, stopped: lookup.stopped, bots: listed.bots, served: bots })) io.note(l);
    for (const a of matched.ambiguous) {
      const label = a.agent.name || a.agent.slug || a.agent.agent_id;
      if (a.boundConflict) {
        io.note(`mupot bound more than one agent to Orca bot (id "${a.boundConflict}"), so "${label}" is not woken here. Ask your admin to fix the conflicting binding.`);
      } else {
        io.note(`"${label}" could not be matched to one local bot alone and was skipped; run \`seatlink init\` to choose.`);
      }
    }
    for (const a of matched.unmatched) {
      const label = a.name || a.slug || a.agent_id;
      io.note(
        a.orca_bot_id
          ? `mupot granted "${label}" for Orca bot id "${a.orca_bot_id}", which is not on this computer.`
          : `mupot granted "${label}", which matched no local Orca bot.`,
      );
    }
  }

  // A seat that is not woken yet stays in the file, also when the request for it failed.
  const askedSeats = seatsRefused(old, { host, lookup, refusals }, "not_granted", "unknown").filter((s) => prev?.seats?.includes(s));
  const keptOff = [...disabledSeats, ...askedSeats];

  const mode = opts.plugin ? "plugin" : "headless";
  let serviceInfo = { installed: false, running: false, pid: null, file: null, kind: null };

  if (opts.plugin) {
    // Enforce single-server invariant (fail closed on serve.lock, foreign/unknown/running/enabled service, or other servers).
    const blocker = await checkPluginModeBlockers({ deps, stateDir, now, checkLock });
    if (blocker.blocked) {
      return failOut(blocker.code, "service", blocker, {
        api,
        tenant,
        host,
        host_agent_id: hostId,
        computer_code: localCode,
        mode,
      });
    }

    const fleetName = prev?.name ?? `seatlink-${slug(host)}`;
    const { config } = buildConfig({ old, api, tenant, host, hostId, keyFile, bots, fleetName, service: false, disabledSeats: keptOff, stopped });
    delete config.serve;
    config.serve_lock = true;
    writeConfigFile(loc.file, config);

    if (!jsonMode) {
      io.ok(`Saved ${loc.file} (Orca plugin mode, serve_lock: true).`);
      io.say(`  Plugin path: ${deps.pluginDir}`);
      io.note("In Orca -> Settings -> Plugins, add the plugin path above (do not also install the background service).");
    }
  } else {
    // Headless daemon mode: refuse silently overwriting an existing plugin-mode config.
    if (old && serveMode(old) !== "launchd") {
      return failOut("plugin_mode", "service", SWITCH_REFUSAL(loc.file), {
        api,
        tenant,
        host,
        host_agent_id: hostId,
        computer_code: localCode,
        mode,
      });
    }
    const fleetName = prev?.name ?? `seatlink-${slug(host)}`;
    const { config } = buildConfig({ old, api, tenant, host, hostId, keyFile, bots, fleetName, service: true, disabledSeats: keptOff, stopped });
    if (!config.serve) config.serve = "headless";
    config.serve_lock = true;
    writeConfigFile(loc.file, config);
    if (!jsonMode) io.ok(`Saved ${loc.file} (serve: "headless", serve_lock: true).`);

    const installed = await installService({ ...deps, io: jsonMode ? null : io, configFile: loc.file, config });
    if (!installed.ok) {
      return failOut(installed.code ?? "service_install_failed", "service", installed, {
        api,
        tenant,
        host,
        host_agent_id: hostId,
        computer_code: localCode,
        config_file: loc.file,
        mode,
      });
    }
    const st = await serviceStatus(deps);
    serviceInfo = {
      installed: st.installed === true,
      running: st.running === true,
      pid: st.pid ?? null,
      file: installed.file ?? st.file ?? null,
      ...(installed.copy ? { kept_copy: installed.copy } : {}),
      kind: installed.kind ?? st.kind ?? null,
    };
    if (!jsonMode) {
      if (st.running) io.ok(`Background service running${st.pid ? ` (pid ${st.pid})` : ""} (${serviceInfo.file}).`);
      else io.note(`Background service installed (${serviceInfo.file}), status: ${st.detail ?? "starting"}.`);
      const linger = await lingerNote(deps);
      if (linger) io.note(linger);
    }
  }

  // Phase 6: Live readiness + optional --verify + honest whoami.handback probe.
  const seatByAgent = new Map();
  const written = loadConfigOrNull(deps).config;
  const managedFleet = existingManaged(written, host);
  for (const s of managedFleet?.seats || []) {
    if (s.enabled !== false && s.mupot_agent_id) seatByAgent.set(s.mupot_agent_id, s);
  }

  const seatHealth = () => {
    const health = readHealth({ file: path.join(stateDir, "service-status.json"), now });
    // A report another process wrote (the service from before this run) says nothing about this one.
    const stale = !health?.fresh || (health.snapshot.pid && serviceInfo.pid && String(health.snapshot.pid) !== String(serviceInfo.pid));
    return new Map((stale ? [] : health.snapshot.seats).map((s) => [s.seat, s]));
  };
  let healthBySeat = seatHealth();
  // The fleet seatlink manages may be set to watch, by hand.
  const watched = Boolean(managedFleet) && managedFleet.mode !== "live";
  const receipts = lastReceipts(path.join(stateDir, "receipts.jsonl"));

  let ticketRes = null;
  const ticketMap = new Map();
  if (bots.length > 0) {
    ticketRes = await mintHostTicket({
      api,
      tenant,
      hostAgentId: hostId,
      key,
      agents: bots.map((b) => b.agent_id),
      fetchImpl,
    });
    if (ticketRes.ok) {
      for (const a of ticketRes.agents) ticketMap.set(a, { ok: true, reason: null });
      for (const r of ticketRes.refused) ticketMap.set(r.agent, { ok: false, reason: r.reason });
    }
  }

  const pausedIds = new Set(listed.bots.filter((x) => x.paused).map((x) => x.id));
  // A service that has just started is still opening its streams: wait a little for them.
  const stillStarting = () => bots.some((b) => ticketMap.get(b.agent_id)?.ok === true && !pausedIds.has(b.bot_id) && streamState(healthBySeat.get(seatByAgent.get(b.agent_id)?.seat)?.transport) === "starting");
  let waited = 0;
  if (!opts.plugin && serviceInfo.running && !watched) {
    for (; waited < STARTING_WAIT_MS && stillStarting(); waited += 1_000) {
      await sleep(1_000);
      healthBySeat = seatHealth();
    }
  }

  // Optional non-destructive --verify wake probe: NEVER claim Wake verified without actual proof.
  let verifyResult = null;
  if (opts.verify) {
    if (typeof deps.verifyWake === "function") {
      const custom = await deps.verifyWake({ api, tenant, hostAgentId: hostId, key, bots, fetchImpl });
      verifyResult = {
        requested: true,
        wake_verified: custom?.verified === true,
        status: custom?.verified === true ? "verified" : custom?.failed ? "failed" : "unverified",
        detail: custom?.detail ?? (custom?.verified === true ? "Idle wake round-trip verified." : "Not yet verified."),
      };
    } else {
      const allTicketsOk = bots.length > 0 && ticketRes?.ok === true && bots.every((b) => ticketMap.get(b.agent_id)?.ok === true);
      const streamsOpen = () => bots.length > 0 && bots.every((b) => healthBySeat.get(seatByAgent.get(b.agent_id)?.seat)?.transport === "open");
      // A service that has just started is still opening its stream: give it half a minute.
      if (!opts.plugin && serviceInfo.running && allTicketsOk && !watched) {
        for (; waited < VERIFY_WAIT_MS && !streamsOpen(); waited += 1_000) {
          await sleep(1_000);
          healthBySeat = seatHealth();
        }
      }
      const allStreamsOpen = opts.plugin || streamsOpen();
      if (!bots.length) {
        verifyResult = { requested: true, wake_verified: false, status: "failed", detail: "No approved bots matched on this computer." };
      } else if (watched) {
        verifyResult = { requested: true, wake_verified: false, status: "failed", detail: "The fleet in fleets.json is set to only watch (mode), so mail wakes no bot." };
      } else if (!allTicketsOk) {
        verifyResult = {
          requested: true,
          wake_verified: false,
          status: "failed",
          detail: `Host ticket check failed (${ticketRes?.ok ? "one or more bots refused" : ticketRes?.reason ?? "unknown"}).`,
        };
      } else if (!opts.plugin && !serviceInfo.running) {
        verifyResult = { requested: true, wake_verified: false, status: "failed", detail: "Background service is not confirmed running." };
      } else if (!opts.plugin && !allStreamsOpen) {
        verifyResult = { requested: true, wake_verified: false, status: "failed", detail: "Daemon transport is not reported open yet in service-status.json." };
      } else {
        verifyResult = {
          requested: true,
          wake_verified: false,
          status: "unverified",
          detail: "Wake channel ready (untested — not yet verified). Trigger \"Test wake\" on mupot or run `seatlink doctor --self-test <bot>` to verify an idle round trip.",
        };
      }
    }
  }

  const botReports = bots.map((b) => {
    const g = byAgentId.get(b.agent_id);
    const boundById = Boolean(g && orcaBotIdOf(g) === b.bot_id);
    const hb = handbackEnabled(g);
    const seat = seatByAgent.get(b.agent_id);
    const hs = seat ? healthBySeat.get(seat.seat) : null;
    const tk = ticketMap.get(b.agent_id) ?? (ticketRes ? { ok: false, reason: ticketRes.reason } : { ok: null, reason: null });
    const rec = receipts.get(b.agent_id);
    return {
      name: b.name,
      orca_bot_id: b.bot_id,
      agent_id: b.agent_id,
      bound_by_orca_bot_id: boundById,
      status: "approved",
      ticket_ok: tk.ok,
      ticket_reason: tk.reason,
      transport: hs?.transport ?? null,
      last_wake_at: rec?.notified?.at ?? null,
      wake_verified: verifyResult?.wake_verified === true,
      wake_status: watched
        ? "watched_only"
        : verifyResult?.wake_verified === true
        ? "verified"
        : tk.ok === false || streamState(hs?.transport) === "failed"
          ? "failed"
          : (opts.plugin || hs?.transport === "open")
            ? "ready_untested"
            : "pending",
      handback: hb ? "on" : "off",
    };
  });

  // `ready` is what the person is told: the same rule for the line and for --json.
  const lines = botReports.map((b) => botLine(
    { ...b, ticket_refused: ticketRes?.ok === true || ["not_granted", "host_key_refused"].includes(ticketRes?.reason) },
    { plugin: opts.plugin === true, serviceRunning: serviceInfo.running, paused: pausedIds.has(b.orca_bot_id), watched },
  ));
  botReports.forEach((b, i) => (b.ready = lines[i].ready));

  const enabledCount = botReports.filter((b) => b.handback === "on").length;
  const disabledCount = botReports.filter((b) => b.handback === "off").length;
  const handbackSummary = {
    enabled_count: enabledCount,
    disabled_count: disabledCount,
    all_wake_only: enabledCount === 0,
    note: disabledCount > 0 ? handbackGuidance(api) : "Task handback: on for all approved bots.",
  };

  const verifyFailed = verifyResult?.status === "failed";

  if (jsonMode) {
    emitJson({
      ok: !verifyFailed,
      phase: "ready",
      api,
      tenant,
      host,
      host_agent_id: hostId,
      computer_code: localCode,
      mode,
      ...(opts.plugin ? { plugin_path: deps.pluginDir } : {}),
      config_file: loc.file,
      approval: {
        status: approvalStatus,
        ...(requestFailed ? { reason: requestFailed } : {}),
        ...(approval?.ok ? { code: approval.code, url: approval.url, request_id: approval.requestId, sig_version: approval.sigVersion, opened_browser: openedBrowser } : {}),
      },
      ...(opts.plugin ? {} : { service: serviceInfo }),
      bots: botReports,
      ...(notApproved.length ? { not_approved: notApproved } : {}),
      handback_summary: handbackSummary,
      ...(verifyResult ? { verify: verifyResult } : {}),
    });
    return verifyFailed ? 1 : 0;
  }

  // What the person sees last: each bot in one line, then what to do now.
  io.say("");

  const details = [];
  const ready = [];
  // A fleet of the person's own, in mode live, is served next to ours and wakes its bots whatever
  // happens to the new ones.
  const ownWakes = (opts.plugin === true || serviceInfo.running) && (written?.fleets ?? []).some((f) => (!f.host || f.host === host) && f.managed_by !== MANAGED_BY && holds(f) && (f.seats || []).some((s) => s.enabled !== false));
  if (!botReports.length && !ownWakes) io.note("No bot is set up to be woken yet.");
  for (const [i, b] of botReports.entries()) {
    const line = lines[i];
    if (line.ready) {
      ready.push(b.name);
      io.ok(line.text);
    } else io.note(line.text);
    const idTag = b.bound_by_orca_bot_id ? `orca_bot_id ${b.orca_bot_id}` : "legacy name match";
    const streamTag = opts.plugin ? "plugin mode" : (b.transport === "open" ? "stream open" : b.transport ? `stream ${b.transport}` : "stream starting");
    const ticketTag = b.ticket_ok === true ? "ticket ok" : b.ticket_ok === false ? `ticket refused (${b.ticket_reason ?? "unknown"})` : "ticket unchecked";
    const detail = `${b.name}: ${idTag}, ${ticketTag}, ${streamTag}, handback ${b.handback}`;
    details.push(detail);
    if (opts.verbose) io.say(`      ${detail}`);
  }
  if (details.length) writeDetails(stateDir, details, now);
  if (leftOut) {
    // The service's own rule for what it asks mupot about when it starts.
    const asked = !opts.plugin && serviceInfo.running && written?.grant_reload !== true
      ? discoverableBots({ config: written, host, bots: listed, granted: lookup.granted, stopped: lookup.stopped ?? [] })
      : null;
    const asksAgain = Boolean(asked) && leftOut.ids.every((id) => asked.some((b) => b.id === id));
    io.note(notApprovedLine(leftOut.names, { wakesSome: botReports.length > 0 || ownWakes, plugin: opts.plugin === true, asksAgain }));
  }
  const handbackOn = botReports.filter((b) => b.handback === "on").map((b) => b.name);
  if (handbackOn.length) io.note(`Task handback is on for ${listWith(handbackOn, "and")}.`);
  if (verifyResult) {
    if (verifyResult.status === "verified") io.ok(`Wake verified: ${verifyResult.detail}`);
    else if (verifyResult.status === "failed") io.fail({ what: `Wake check failed: ${verifyResult.detail}`, todo: "Run `seatlink doctor` to inspect what needs attention.", who: "you" });
    else io.note(`Wake check: ${verifyResult.detail}`);
  }
  if (approveHere?.length) {
    io.say("");
    io.say(`  Code: ${approval.code}`);
    io.say(`  ${approval.url}`);
    io.say(`  ${approveHereLine({ pickedUp: serviceInfo.running && old?.grant_reload !== true })}`);
  } else if (!verifyFailed) {
    io.say("");
    if (!ready.length && ownWakes) io.say(`Done. Seatlink goes on waking the bots of your own fleet in fleets.json.${botReports.length ? " For the others, run `seatlink doctor` to see what is missing." : ""}`);
    else if (!ready.length && lines.some((l) => l.starting)) io.say("Almost done. Run `seatlink doctor` in a moment to see that it is ready.");
    else if (!ready.length) io.say("Not done yet: no bot is woken. Run `seatlink doctor` to see what is missing.");
    else if (opts.plugin) io.say("Done. Now add the plugin path above in Orca → Settings → Plugins.");
    else if (approvalStatus === "approved") io.say(`Done. The page you approved shows whether ${listWith(ready, "and")} wake${ready.length === 1 ? "s" : ""}.`);
    else io.say(`Done. To see it: open ${listWith(ready, "or")} in mupot and press Test wake.`);
  }
  return verifyFailed ? 1 : 0;
}
