// Wiring: config -> seats -> (Mupot hints, Orca status events). Kept separate from main.mjs so the
// whole service runs under `node --test` with fake Orca/Mupot and no plugin host.
//
// Transport, per fleet (`"transport"` in fleets.json):
//   "sse"     deprecated auth_mode=bearer only: one peek-only /api/inbox/stream per seat.
//   "channel" default for harness OAuth: one WebSocket per host identity (lib/channel.mjs), signed with
//             the fleet's `host_agent_id` key (`host_key_file`) and scoped by Mupot grants. Needs
//             the Mupot seat-events channel deployed; otherwise it refuses with channel_unavailable.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { Seat } from "./seat.mjs";
import { BotSeat } from "./bot-seat.mjs";
import { makeRegistry } from "./registry.mjs";
import { openInboxStream, probeWeld, backoffDelay, abortableSleep } from "./mupot.mjs";
import { seatAuth } from "./auth.mjs";
import { holds } from "./grant-seats.mjs";
import { makeWakeReceipter, makeReceiptBudget, STOP_WAIT_MS } from "./wake-receipt.mjs";
import { openFleetChannel, loadHostKey, DEFAULT_KEEPALIVE_MS } from "./channel.mjs";

// mupot holds at most 8 authenticated sockets per host (MAX_SOCKETS_PER_HOST, seat-events.ts). A
// grant reload opens one socket per batch of newly granted agents and never moves an agent off the
// socket that holds it, so past this many it asks for one restart instead (which regroups them).
export const MAX_CHANNELS_PER_HOST = 6;
import { waitForHostId } from "./host-identity.mjs";
import { approvalBotSpecs, createApprovalCache, makeApprovalReasonLog, waitingWordsFor } from "./approval-link.mjs";
import * as stateMod from "./state.mjs";
import { makeAlerter, ALERT_NOTIFY_ENV } from "./alerts.mjs";
import {
  makeFlightReporter,
  clampFailedGrace,
  clampMissingGrace,
  clampAlertEscalate,
  clampRetryAlert,
  clampOrcaReadAlert,
  normalizeFlightSource,
  FLIGHT_SOURCE_ORCA,
} from "./flights.mjs";
import { cleanText } from "./flights-client.mjs";
import { makeOperatorNotifier } from "./operator-notify.mjs";
import { resolveHerdrSeatsFile, resolveNotifyScript, notifyScriptProblem } from "./local-paths.mjs";

// The Herdr seatlink streams and injects for the agent UUIDs listed in its roster (config
// "herdr_seats_file"; lib/local-paths.mjs). Two
// injectors on one UUID is the double-consumer failure, so while it runs, every seat whose UUID
// Herdr serves is forced to observe. Seats Herdr does not serve may go live. If Herdr is running
// and its roster cannot be read, the answer is "it might serve anything": every seat is forced
// to observe (fail closed).
export function herdrServedUuids(file) {
  try {
    const d = JSON.parse(fs.readFileSync(file, "utf8"));
    const seats = Array.isArray(d?.seats) ? d.seats : Object.values(d?.seats ?? {});
    const ids = seats.map((s) => s?.mupot_agent_id).filter((x) => typeof x === "string" && x);
    return ids.length ? new Set(ids) : null;
  } catch {
    return null;
  }
}

// Only this user's processes count: another account's process must not force seats to observe.
export function herdrSeatlinkRunning({ uid = process.getuid?.(), exec = execFileSync } = {}) {
  try {
    exec("/usr/bin/pgrep", [...(uid === undefined ? [] : ["-u", String(uid)]), "-f", "seatlink.mjs --serve"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

export function createSeatlink({
  config,
  orca,
  log,
  host = stateMod.thisHost(),
  state = stateMod,
  registry = makeRegistry({ orca }),
  fetchImpl = fetch,
  WebSocketImpl = globalThis.WebSocket,
  herdrRunning = () => herdrSeatlinkRunning(),
  herdrUuids = null, // default: the roster from config "herdr_seats_file" (lib/local-paths.mjs)
  alerter = makeAlerter({ log, notify: makeOperatorNotifier({ script: resolveNotifyScript({ config, log }) }) }), // pushes only when MUPOT_SEATLINK_ALERT_NOTIFY=1
  env = process.env,
  flightReporter = null, // test hook; default built from fleets.json
  streamOptions = {}, // test hook for the SSE retry policy (sleep, random, now, thresholds)
  fence = () => true, // serve-lock check (lib/serve-lock.mjs verify); seats call it before every new send
  drainMs = 45_000, // stop() waits this long at most for in-flight sends (orca send itself times out at 30s)
  hostIdOptions = {}, // test hook for waitForHostId (sleep, firstMs, maxMs, nowSec)
  approvals = createApprovalCache(), // the open approval link while this computer waits (lib/approval-link.mjs)
  listBots = async () => ({ ok: false }), // `orca bot list` for the approval request ({ ok, bots }); unreadable: no request is sent
  openChannel = openFleetChannel, // test hook
  maxChannelsPerHost = MAX_CHANNELS_PER_HOST,
}) {
  const api = config.mupot_api_url || "https://mupot.mumega.com";
  const seats = new Map();
  // Every channel routes by agent through this one map (agent -> seat), so a seat a grant reload
  // takes away gets no more hints from any socket, and an agent is never routed to two seats.
  const byAgent = new Map();
  // Open channels per host identity (grant_reload adds one per batch of newly granted agents).
  const channels = new Map(); // hostAgentId -> [{ control, agents: Set }]
  const ac = new AbortController();
  if (env[ALERT_NOTIFY_ENV] === "1") {
    const script = resolveNotifyScript({ config });
    const why = script ? notifyScriptProblem(script) : "not configured";
    if (why) log(`alerts are on (${ALERT_NOTIFY_ENV}=1) but the notify script ${script ?? ""} is ${why}: alerts are logged only. Set "operator_notify_script" in your config to a script you own.`);
  }
  if (!herdrUuids) {
    const roster = resolveHerdrSeatsFile({ config, log });
    herdrUuids = () => herdrServedUuids(roster);
  }
  const herdr = herdrRunning();
  // null while Herdr runs = roster unreadable → treat every UUID as Herdr's (fail closed).
  const herdrOwns = herdr ? herdrUuids() : new Set();
  const heldByHerdr = (uuid) => herdr && (herdrOwns === null || herdrOwns.has(uuid));
  if (herdr && herdrOwns === null) log("Herdr seatlink is running and its roster is unreadable — every seat forced to observe");
  // Wake receipts: one set of proof ids and one request limit for the whole process, not per seat.
  const wakeClaimed = new Set();
  const wakeBudget = makeReceiptBudget();
  // One seat object for one seat entry. Not registered anywhere: the caller does that.
  const makeSeat = (spec, fleet) => {
    const wantLive = fleet.mode === "live";
    const live = wantLive && !heldByHerdr(spec.mupot_agent_id);
    if (wantLive && !live) log(`${spec.seat}: mode=live but the Herdr seatlink serves ${spec.mupot_agent_id} — forcing observe`);
    const auth = seatAuth(spec, fleet);
    // delivery_kind "bot" / "mail": Orca mail to a bot or a chat session instead of typing into a pane.
    const SeatKind = spec.delivery_kind === "bot" || spec.delivery_kind === "mail" ? BotSeat : Seat;
    const seat = new SeatKind({
      spec: { ...spec, auth_mode: auth.mode },
      fleet: fleet.name,
      live,
      orca,
      registry,
      receipt: state.receipt,
      setCursor: state.setCursor,
      log,
      alert: alerter,
      streamDownMs: config.stream_down_alert_ms,
      fence,
      // Live seats resume above the notified cursor. Observe starts from 0 so a dry run shows
      // the whole unread backlog and never moves the cursor live mode depends on.
      floor: live ? state.getCursor(spec.mupot_agent_id) : 0,
    });
    seat.auth = auth;
    seat.holds = holds(fleet); // false: a hand-made fleet that only watches
    // Opt-in features, off unless the fleet or the seat says true (seat overrides fleet).
    const opt = (k) => (spec[k] !== undefined ? spec[k] === true : fleet[k] === true);
    seat.opts = { orcaMail: opt("orca_mail_bridge"), statusReport: opt("status_report") };
    seat.via = auth.transport;
    seat.hostIdentity = { hostAgentId: fleet.host_agent_id ?? null, keyFile: fleet.host_key_file ?? null };
    // Wake receipts only for a live bot or mail seat on a signed host channel (never a terminal seat). Identity is read when a receipt is
    // sent, so a host id found later (whoami, grant weld) counts too.
    if (live && config.mupot_tenant && fleet.host_key_file && SeatKind === BotSeat) {
      seat.wake = makeWakeReceipter({
        api,
        tenant: config.mupot_tenant,
        identity: () => {
          const hostAgentId = seat.hostIdentity?.hostAgentId;
          const key = seat.hostIdentity?.keyFile ? loadHostKey(seat.hostIdentity.keyFile) : null;
          return hostAgentId ? { hostAgentId, key } : null;
        },
        fetchImpl,
        claimed: wakeClaimed,
        budget: wakeBudget,
      });
    }
    return seat;
  };

  // One consumer per agent and one seat per name, so the seat that wakes wins whatever the order in
  // the file: live fleets first, then a managed fleet that only watches, then hand-made ones that do.
  const rank = (fleet) => (fleet.mode === "live" ? 0 : holds(fleet) ? 1 : 2);
  const ranked = new Map(); // seat name -> rank of the fleet that has it
  const leftOut = (name, fleet, by) => log(`${name}: two seats have this name; the one in fleet ${fleet} is left out (the one in fleet ${by} stands)`);
  for (const fleet of [...config.fleets].sort((a, b) => rank(a) - rank(b))) {
    if (fleet.host && fleet.host !== host) {
      // One bridge per machine, serving only its own fleets. Said out loud: a wrong host name
      // would otherwise make a whole fleet silently deaf.
      log(`fleet ${fleet.name}: host ${fleet.host} is not this machine (${host}) — not served here`);
      continue;
    }
    for (const spec of fleet.seats || []) {
      if (spec.enabled === false) continue;
      if (byAgent.has(spec.mupot_agent_id)) {
        log(`${spec.seat}: agent ${spec.mupot_agent_id} already served by another seat entry — skipped (one consumer per UUID)`);
        continue;
      }
      const old = seats.get(spec.seat);
      if (old && ranked.get(spec.seat) < rank(fleet)) {
        leftOut(spec.seat, fleet.name, old.fleet);
        continue;
      }
      if (old) {
        // Both count alike: the later one stands, as before.
        leftOut(spec.seat, old.fleet, fleet.name);
        old.stop?.();
        byAgent.delete(old.agent);
      }
      const seat = makeSeat(spec, fleet);
      byAgent.set(seat.agent, seat);
      seats.set(spec.seat, seat);
      ranked.set(spec.seat, rank(fleet));
    }
  }

  // One channel for `list` (seats of one host identity). Registered so a grant reload can count the
  // host's sockets and take one agent off the channel that holds it.
  const since = (seat) => (seat.live ? state.getCursor(seat.agent) : 0);
  const openFor = ({ hostAgentId, key, list }) => {
    const control = {};
    const entry = { control, agents: new Set(list.map((s) => s.agent)) };
    // A callback reaches a seat only while that seat is still the one serving its agent: a channel
    // whose seat a reload replaced never writes to the replacement (its hints, backlog or state).
    const own = new Map(list.map((s) => [s.agent, s]));
    const mine = (agent) => {
      const s = own.get(agent);
      return s && byAgent.get(agent) === s ? s : null;
    };
    const p = openChannel({
      api,
      identity: hostAgentId && key && config.mupot_tenant ? { tenant: config.mupot_tenant, hostAgentId, key } : null,
      seats: list.map((s) => ({ agent: s.agent, spec: s.spec, since: () => since(s) })),
      onHints: (agent, hints) => mine(agent)?.onHints(hints),
      onBacklog: (agent, b) => {
        const s = mine(agent);
        if (s) s.unread = b.unread;
      },
      onState: (agent, st) => {
        const s = mine(agent);
        if (s) s.setTransport(st);
      },
      log,
      signal: ac.signal,
      fetchImpl,
      WebSocketImpl,
      keepaliveMs: Number(config.channel_keepalive_ms ?? DEFAULT_KEEPALIVE_MS),
      control,
    });
    // Registered only once the channel is under way: a throw above leaves nothing behind.
    if (hostAgentId) {
      if (!channels.has(hostAgentId)) channels.set(hostAgentId, []);
      channels.get(hostAgentId).push(entry);
    }
    Promise.resolve(p).then(
      () => (entry.done = true),
      () => (entry.done = true),
    );
    return entry;
  };
  const liveChannels = (hostAgentId) => (channels.get(hostAgentId) ?? []).filter((c) => !c.done && c.control.running?.() !== false);

  // Per-host Orca bot_id -> flight target map (only populated when flight_source === "orca").
  // Slice 1 requires explicit seat-level `flight_reporting: true` in fleets.json; dynamic
  // grant_reload seats are never auto-enrolled, and revoked seats are removed immediately.
  const BOT_UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
  const botToFlightAgent = new Map();
  const botEnrollmentSeq = new Map();
  const configuredFlightTargets = new Map();
  const hostFlightCreds = new Map();

  // Flight reporting (opt-in): a fleet with flight_reporting:true signs as its host identity.
  let flights = flightReporter;
  if (!flights) {
    const localFleets = (config.fleets || []).filter((x) => !x.host || x.host === host);
    const localFlightFleets = localFleets.filter((x) => x.flight_reporting === true);
    const orcaFleets = localFlightFleets.filter((x) => normalizeFlightSource(x.flight_source ?? config.flight_source) === FLIGHT_SOURCE_ORCA);
    const legacyFleets = localFlightFleets.filter((x) => normalizeFlightSource(x.flight_source ?? config.flight_source) !== FLIGHT_SOURCE_ORCA);
    let hasValidOrcaFleet = false;
    if (orcaFleets.length > 0) {
      const allLocalBotSeats = new Map(); // botId -> [{ seat, agentId, fleet }]
      for (const lf of localFleets) {
        for (const spec of lf.seats || []) {
          if (spec.enabled === false) continue;
          if (typeof spec.bot_id !== "string" || !BOT_UUID_RE.test(spec.bot_id) || typeof spec.mupot_agent_id !== "string" || !spec.mupot_agent_id) continue;
          const bId = spec.bot_id.toLowerCase();
          if (!allLocalBotSeats.has(bId)) allLocalBotSeats.set(bId, []);
          allLocalBotSeats.get(bId).push({ seat: spec.seat, agentId: spec.mupot_agent_id, fleet: lf.name });
        }
      }
      const candidates = new Map(); // botId -> target[]
      for (const f of orcaFleets) {
        const key = f.host_key_file ? loadHostKey(f.host_key_file) : null;
        if (!key || !f.host_agent_id || !config.mupot_tenant || !orca.listWorkers) {
          log(`fleet ${f.name}: flight_reporting is on (flight_source=orca) but host key, host_agent_id, tenant or orca worker listing is missing — flights not reported`);
          continue;
        }
        hasValidOrcaFleet = true;
        hostFlightCreds.set(f.host_agent_id, { api, tenant: config.mupot_tenant, hostAgentId: f.host_agent_id, key });
        const fleetAllowLegacy = f.flight_allow_legacy_task_markers !== undefined
          ? f.flight_allow_legacy_task_markers === true
          : config.flight_allow_legacy_task_markers === true;
        for (const spec of f.seats || []) {
          if (spec.enabled === false) continue;
          if (spec.flight_reporting !== true) continue; // Slice 1: explicit seat-level opt-in required
          if (spec.delivery_kind !== "bot" || typeof spec.bot_id !== "string" || !BOT_UUID_RE.test(spec.bot_id) || typeof spec.mupot_agent_id !== "string" || !spec.mupot_agent_id) {
            log(`${spec.seat}: seat-level flight_reporting is on but delivery_kind=bot, valid bot_id UUID, or mupot_agent_id is missing — excluded from flight reporting`);
            continue;
          }
          const botId = spec.bot_id.toLowerCase();
          const target = {
            agentId: spec.mupot_agent_id,
            seat: spec.seat,
            fleet: f.name,
            hostAgentId: f.host_agent_id,
            key,
            tenant: config.mupot_tenant,
            api,
            allowLegacyTaskMarkers: fleetAllowLegacy,
          };
          if (!candidates.has(botId)) candidates.set(botId, []);
          candidates.get(botId).push(target);
        }
      }
      for (const [botId, list] of candidates) {
        const otherAgentSeats = (allLocalBotSeats.get(botId) ?? []).filter((s) => s.agentId !== list[0].agentId);
        if (list.length > 1 || otherAgentSeats.length > 0) {
          const seatNames = [...new Set([...list.map((t) => cleanText(t.seat)), ...otherAgentSeats.map((s) => cleanText(s.seat))])];
          alerter.alert(
            `flights:dup-bot:${botId}`,
            `duplicate_bot_mapping: bot ${botId} maps to multiple seats (${seatNames.join(", ")}); flight reporting disabled for this bot`,
          );
          continue;
        }
        botEnrollmentSeq.set(botId, 1);
        botToFlightAgent.set(botId, { ...list[0], enrollmentGen: 1 });
        configuredFlightTargets.set(botId, list[0]);
      }
    }
    const legacyTargets = [];
    for (const f of legacyFleets) {
      if (!f.flight_agent_id) continue;
      const key = f.host_key_file ? loadHostKey(f.host_key_file) : null;
      if (key && f.host_agent_id && config.mupot_tenant && orca.listWorkers) {
        if (!hostFlightCreds.has(f.host_agent_id)) {
          hostFlightCreds.set(f.host_agent_id, { api, tenant: config.mupot_tenant, hostAgentId: f.host_agent_id, key });
        }
        legacyTargets.push({ agentId: f.flight_agent_id, hostAgentId: f.host_agent_id, key, tenant: config.mupot_tenant, api });
      } else {
        log(`fleet ${f.name}: flight_reporting is on but host key, host_agent_id, flight_agent_id, tenant or orca worker listing is missing — flights not reported`);
      }
    }
    if (hasValidOrcaFleet) {
      const singleHostCreds = hostFlightCreds.size === 1 ? [...hostFlightCreds.values()][0] : null;
      flights = makeFlightReporter({
        orca,
        api,
        tenant: config.mupot_tenant,
        ...(singleHostCreds ? { hostAgentId: singleHostCreds.hostAgentId, key: singleHostCreds.key } : {}),
        flightSource: FLIGHT_SOURCE_ORCA,
        targetsForBot: () => botToFlightAgent,
        hostCredentialsFor: (hid) => hostFlightCreds.get(hid) ?? null,
        legacyTargets,
        alerter,
        allowLegacyTaskMarkers: config.flight_allow_legacy_task_markers === true,
        missingGraceMs: clampMissingGrace(config.flight_missing_grace_ms),
        alertEscalateMs: clampAlertEscalate(config.flight_alert_escalate_ms),
        retryAlertMs: clampRetryAlert(config.flight_retry_alert_ms),
        orcaReadAlertMs: clampOrcaReadAlert(config.flight_orca_read_alert_ms),
        store: state.flightStore ?? stateMod.flightStore,
        log,
        fetchImpl,
        failedGraceMs: clampFailedGrace(config.flight_failed_grace_ms),
        // Host-signed task handback on a worker's PR (off unless fleets.json says exactly `"handback": true`).
        handback: config.handback === true,
        fence,
      });
    } else if (legacyTargets.length > 0) {
      // Task reads (a dispatch that reads failed with no outcome is checked against its mupot tasks) sign with
      // this same host key through mupot's task-status door (0.2.4): no token file, no new grant.
      const firstLegacy = legacyTargets[0];
      flights = makeFlightReporter({
        orca,
        api,
        tenant: config.mupot_tenant,
        hostAgentId: firstLegacy.hostAgentId,
        key: firstLegacy.key,
        agentId: firstLegacy.agentId,
        legacyTargets,
        hostCredentialsFor: (hid) => hostFlightCreds.get(hid) ?? null,
        alerter,
        store: state.flightStore ?? stateMod.flightStore,
        log,
        fetchImpl,
        failedGraceMs: clampFailedGrace(config.flight_failed_grace_ms),
        // Host-signed task handback on a worker's PR (off unless fleets.json says exactly `"handback": true`).
        handback: config.handback === true,
        fence,
      });
    }
  }

  // Flight ticks are tracked like seat chains: stop() starts no new one and drains those in flight,
  // so the serve lock is released only after they settle.
  let stopped = false;
  const flightTicks = new Set();
  const tickFlights = (opts) => {
    if (!flights || stopped) return Promise.resolve(null);
    let p;
    try {
      p = Promise.resolve(flights.tick(opts)).catch(() => ({ errors: 1 })); // starts synchronously, as before
    } catch {
      p = Promise.resolve({ errors: 1 });
    }
    flightTicks.add(p);
    p.finally(() => flightTicks.delete(p));
    return p;
  };

  let reloadChain = Promise.resolve();
  const applyReload = async ({ fleet, hostAgentId, remove = [], add = [] }) => {
    const out = { removed: [], added: [], skipped: [], restart: false };
    if (stopped) return out;
    // 1. Take away. A seat of another fleet is never taken away by a reload.
    const leaving = [];
    const removedFlightBots = [];
    // A seat that only watches, of a fleet made by hand, gives way to a new seat for its agent.
    const giving = new Set(add.map((s) => s.mupot_agent_id).filter((a) => byAgent.get(a)?.holds === false && byAgent.get(a).fleet !== fleet.name));
    for (const agent of new Set([...remove, ...giving])) {
      const seat = byAgent.get(agent);
      if (!seat || (seat.fleet !== fleet.name && !giving.has(agent))) continue;
      seat.stop?.();
      byAgent.delete(agent);
      seats.delete(seat.name);
      const removedBotId = typeof seat.spec?.bot_id === "string" ? seat.spec.bot_id.toLowerCase() : null;
      if (removedBotId) {
        const mapped = botToFlightAgent.get(removedBotId);
        if (mapped && mapped.agentId === agent && mapped.fleet === fleet.name) {
          botToFlightAgent.delete(removedBotId);
          botEnrollmentSeq.set(removedBotId, (botEnrollmentSeq.get(removedBotId) ?? 1) + 1);
          removedFlightBots.push(removedBotId);
        }
      }
      for (const list of channels.values()) for (const c of list) if (c.agents.delete(agent)) c.control.drop?.(agent);
      seat.setTransport("removed");
      leaving.push(seat);
      if (giving.has(agent)) log(`grant reload: fleet ${seat.fleet} only watches ${seat.name}; fleet ${fleet.name} wakes its agent now`);
      else out.removed.push(seat.name);
    }
    if (removedFlightBots.length) flights?.recordEnrollmentTransition?.(removedFlightBots);
    // A seat taken away finishes the send it already started (bounded, as on stop()) BEFORE any
    // replacement for the same agent exists: never two consumers for one agent, not even briefly.
    if (leaving.length) {
      let timer;
      const cap = new Promise((resolve) => {
        timer = setTimeout(resolve, drainMs);
        timer.unref?.();
      });
      await Promise.race([Promise.allSettled(leaving.map((x) => x.chain)).then(() => clearTimeout(timer)), cap]);
    }
    if (stopped) return out;
    // 2. Add, all or nothing.
    const fresh = [];
    const usedBots = new Set([...seats.values()].filter((x) => x.holds !== false).map((x) => (typeof x.spec?.bot_id === "string" ? x.spec.bot_id.toLowerCase() : null)).filter(Boolean));
    const names = new Set(seats.keys());
    for (const spec of add) {
      const specBotId = typeof spec.bot_id === "string" ? spec.bot_id.toLowerCase() : null;
      if (byAgent.has(spec.mupot_agent_id) || fresh.some((f) => f.mupot_agent_id === spec.mupot_agent_id)) {
        out.skipped.push({ seat: spec.seat, why: "already_served" });
      } else if (specBotId && (usedBots.has(specBotId) || fresh.some((f) => typeof f.bot_id === "string" && f.bot_id.toLowerCase() === specBotId))) {
        out.skipped.push({ seat: spec.seat, why: "bot_in_use" });
      } else if (names.has(spec.seat) || fresh.some((f) => f.seat === spec.seat)) {
        out.skipped.push({ seat: spec.seat, why: "seat_name_in_use" });
      } else fresh.push(spec);
    }
    if (fresh.length) {
      const key = fleet.host_key_file ? loadHostKey(fleet.host_key_file) : null;
      if (!hostAgentId || !key || !config.mupot_tenant) {
        for (const spec of fresh) out.skipped.push({ seat: spec.seat, why: "host_identity_missing" });
      } else if (liveChannels(hostAgentId).length >= maxChannelsPerHost) {
        out.restart = true;
      } else {
        const built = [];
        for (const spec of fresh) {
          const seat = makeSeat(spec, fleet); // may throw: nothing is registered yet
          if (seat.auth.error || seat.via !== "channel" || (seat.auth.mode !== "oauth-harness" && seat.spec.mupot_token_file)) {
            out.skipped.push({ seat: spec.seat, why: seat.auth.error ?? "needs_restart" });
            continue;
          }
          seat.weld = "grant";
          seat.hostIdentity.hostAgentId = hostAgentId;
          built.push(seat);
        }
        if (built.length) {
          for (const seat of built) {
            byAgent.set(seat.agent, seat);
            seats.set(seat.name, seat);
            seat.setTransport("connecting");
          }
          try {
            openFor({ hostAgentId, key, list: built });
          } catch (e) {
            for (const seat of built) {
              seat.stop?.();
              if (byAgent.get(seat.agent) === seat) byAgent.delete(seat.agent);
              if (seats.get(seat.name) === seat) seats.delete(seat.name);
            }
            throw e;
          }
          // Restore explicit configured flight_reporting:true targets after successful re-addition
          // (e.g. planReload remove+add resubscription on refused:paused); never auto-enroll dynamic
          // wake-only seats.
          for (const seat of built) {
            const addedBotId = typeof seat.spec?.bot_id === "string" ? seat.spec.bot_id.toLowerCase() : null;
            const configured = addedBotId ? configuredFlightTargets.get(addedBotId) : null;
            if (
              configured
              && seat.spec?.flight_reporting === true
              && configured.fleet === fleet.name
              && configured.agentId === seat.agent
              && !botToFlightAgent.has(addedBotId)
            ) {
              botToFlightAgent.set(addedBotId, { ...configured, seat: seat.name, enrollmentGen: botEnrollmentSeq.get(addedBotId) ?? 1 });
            }
          }
          out.added.push(...built.map((x) => x.name));
        }
      }
    }
    return out;
  };

  let watchTimer = null;
  const service = {
    seats,
    watchStreams(now) {
      let raised = 0;
      for (const seat of seats.values()) if (seat.watchStream(now)) raised++;
      return raised;
    },
    async start() {
      const welded = [];
      const openSse = (seat) => {
        // Not "open" until the stream really opens: the seat reports through onState.
        seat.setTransport("connecting");
        openInboxStream({
          spec: seat.spec,
          api,
          getSince: () => since(seat),
          onHints: (h) => seat.onHints(h),
          log,
          signal: ac.signal,
          fetchImpl,
          onState: (st) => seat.setTransport(st),
          alert: alerter,
          ...streamOptions,
        });
      };
      // A weld probe that fails for a reason that can pass later (401 burst, 5xx, timeout, network)
      // must not park the seat forever: retry with the same capped, jittered backoff as the stream.
      // Config errors (no token, wrong UUID, malformed) stay fatal. The seat's stream-down
      // watchdog raises the ALERT if this goes on for 10 minutes.
      const retryableWeld = (reason) => /^(401|timeout|probe_failed|http_5\d\d)$/.test(reason);
      const retryWeld = async (seat) => {
        const sleep = streamOptions.sleep ?? abortableSleep;
        for (let attempt = 0; !ac.signal.aborted; attempt++) {
          const delay = backoffDelay(attempt, { max: streamOptions.backoffMaxMs, random: streamOptions.random });
          log(`${seat.name}: weld ${seat.weld} is retryable; probing again in ${delay}ms (attempt ${attempt + 1})`);
          await sleep(delay, ac.signal);
          if (ac.signal.aborted) return;
          const weld = await probeWeld(seat.spec, api, { fetchImpl });
          if (weld.ok) {
            seat.weld = "ok";
            log(`${seat.name}: weld ok after retry`);
            openSse(seat);
            return;
          }
          seat.weld = weld.reason;
          seat.setTransport(`weld:${weld.reason}`);
          if (!retryableWeld(weld.reason)) {
            log(`${seat.name}: weld ${weld.reason} (config ${seat.agent}, token ${weld.bound || "none"}) — no hints, no injection`);
            return;
          }
        }
      };
      await Promise.all(
        [...seats.values()].map(async (seat) => {
          if (seat.auth.error) {
            seat.weld = "not_checked";
            seat.setTransport(`refused:${seat.auth.error}`);
            log(`${seat.name}: ${seat.auth.error} — no hints, no injection`);
            return;
          }
          if (seat.auth.mode === "oauth-harness") {
            // Mupot's signed ticket resolves the configured UUID against host grants. This is
            // wake authority only; it does not prove the child harness's OAuth agent binding.
            seat.weld = "grant";
            welded.push(seat);
            return;
          }
          log(`${seat.name}: DEPRECATED auth_mode=bearer; sign in through the harness and use the signed wake channel`);
          // Channel seats are authorized by the Mupot grant behind the host ticket, so a seat token
          // is optional there. When one IS configured it must still weld to the configured UUID:
          // a mismatched token is a config error, and it fails closed like on the SSE path.
          if (seat.via === "channel" && !seat.spec.mupot_token_file) {
            seat.weld = "grant";
            welded.push(seat);
            return;
          }
          const weld = await probeWeld(seat.spec, api, { fetchImpl });
          if (!weld.ok) {
            seat.weld = weld.reason;
            seat.setTransport(`weld:${weld.reason}`);
            log(`${seat.name}: weld ${weld.reason} (config ${seat.agent}, token ${weld.bound || "none"}) — no hints, no injection`);
            if (seat.via === "sse" && retryableWeld(weld.reason)) retryWeld(seat).catch((e) => log(`${seat.name}: weld retry stopped: ${e?.code ?? e?.name ?? "error"}`));
            return;
          }
          seat.weld = "ok";
          welded.push(seat);
        }),
      );
      for (const seat of welded.filter((s) => s.via === "sse")) openSse(seat);
      // One channel per host identity: every fleet on this machine that signs as the same
      // host_agent_id shares one socket and one keepalive timer. A fleet with no host_agent_id is
      // grouped by its key file and finds its id from the key (lib/host-identity.mjs) first.
      const groups = new Map();
      for (const seat of welded.filter((s) => s.via === "channel")) {
        const k = seat.hostIdentity.hostAgentId ?? `key:${seat.hostIdentity.keyFile ?? ""}`;
        if (!groups.has(k)) groups.set(k, { hostAgentId: seat.hostIdentity.hostAgentId, keyFile: seat.hostIdentity.keyFile, seats: [] });
        groups.get(k).seats.push(seat);
      }
      for (const g of groups.values()) {
        const key = g.keyFile ? loadHostKey(g.keyFile) : null;
        // Only the seats still served when the channel opens (a reload may have taken one away
        // while the host id was being looked up).
        const open = (hostAgentId) => openFor({ hostAgentId, key, list: g.seats.filter((s) => byAgent.get(s.agent) === s) });
        if (g.hostAgentId || !key || !config.mupot_tenant) {
          open(g.hostAgentId);
          continue;
        }
        // No host id in the config: ask mupot which host agent holds this key, quietly, until an
        // admin has registered it. Kept in memory only (the service never rewrites its config;
        // `seatlink init` saves it).
        const reasonLog = makeApprovalReasonLog(log);
        for (const s of g.seats) s.setTransport("waiting:approval");
        waitForHostId({
          api, tenant: config.mupot_tenant, key, fetchImpl, signal: ac.signal, ...hostIdOptions,
          // While the key is not enrolled: ask for an approval link, for this computer and its bots.
          approve: async () => {
            const bots = approvalBotSpecs({ seats: g.seats.map((s) => s.spec), listed: await listBots().catch(() => ({ ok: false })) });
            return approvals.ask({ api, tenant: config.mupot_tenant, key, computer: host, bots, fetchImpl });
          },
          onWaiting: (reason, retry, approval) => {
            // A log line never holds the admin code (null): seatlink doctor shows it on the screen.
            const w = waitingWordsFor(reason, null, approval, { service: true, keyFile: g.keyFile });
            log(`${w.what} ${w.todo}${retry ? " (seatlink keeps checking by itself)" : ""}`);
            if (reason === "not_enrolled") reasonLog(approval);
            if (!retry) for (const s of g.seats) s.setTransport(`refused:${reason}`);
          },
        }).then((hostAgentId) => {
          if (!hostAgentId || ac.signal.aborted) return;
          log(`mupot approved this computer (host ${hostAgentId}); connecting`);
          for (const s of g.seats) s.hostIdentity.hostAgentId = hostAgentId;
          open(hostAgentId);
        }, (e) => log(`host identity lookup stopped: ${e?.code ?? e?.name ?? "error"}`));
      }
      // Watchdog: one ALERT line per seat that has had no open stream for too long. Cheap, in
      // memory only; it neither opens nor closes anything.
      const every = Number(config.stream_watch_ms ?? 60_000);
      if (every > 0) {
        watchTimer = setInterval(() => service.watchStreams(), every);
        watchTimer.unref?.();
      }
      tickFlights({ force: true });
      log(`started: ${[...seats.values()].map((s) => `${s.name}(${s.live ? "live" : "observe"},${s.via},weld=${s.weld})`).join(" ")}`);
    },
    // Orca `agent.status.changed` payload: { worktreeId, paneKey, state, receivedAt }.
    // Must return fast — the plugin host waits for the handler before acking the event.
    onAgentStatus(payload) {
      tickFlights();
      const name = registry.seatForPane(payload?.paneKey, payload?.worktreeId);
      if (!name) return;
      seats.get(name)?.onStatus(payload.state);
    },
    // Headless hosts get no agent.status events; run-headless.mjs calls this on a timer instead.
    // The reporter itself skips a tick while one runs or within its minGapMs. Never rejects.
    flightsEnabled: Boolean(flights),
    tickFlights(opts) {
      return tickFlights(opts);
    },
    status() {
      return [...seats.values()].map((s) => ({
        seat: s.name,
        auth_mode: s.auth.mode,
        fleet: s.fleet,
        mode: s.live ? "live" : "observe",
        weld: s.weld ?? "pending",
        via: s.via,
        transport: s.transport,
        agent: s.status,
        pending: s.queue.size,
        unread: s.unread,
        inflight: Boolean(s.inflight),
        deliveries: s.deliveries, // lets the headless probe discard observations it overlapped
        terminal: registry.lookup(s.name)?.handle ?? null,
        ...(s instanceof BotSeat ? { delivery_kind: s.kind, mail_to: s.target.ok ? s.target.to : `invalid:${s.target.reason}`, bot: s.target.ok ? s.target.botId : null, bot_mail_type: s.target.mailType ?? null, bot_on: s.target.botOn ?? null, degraded: s.degraded ?? null } : {}),
      }));
    },
    /**
     * grant_reload (lib/grant-reload.mjs): change which agents the running service serves, with no
     * restart. Only seats of `fleet` (the `seatlink init` fleet) are ever taken away.
     *   remove: [agent id]  each seat stops (no new send), leaves the route map, and is dropped from
     *                        the channel that holds it. Every other subscription stays as it is.
     *   add:    [seat spec] each gets a new seat. An agent already served (by any fleet) or a bot
     *                        already used by a seat is skipped: one agent, one consumer; one bot, one
     *                        agent. The new seats share ONE new channel; no existing socket is touched.
     * Additions are all or nothing: if building or subscribing them throws, none is kept, and the
     * next reload tries again (the plan is worked out from what is served, so it heals itself).
     * Reloads never overlap. → { removed: [seat], added: [seat], skipped: [{ seat, why }], restart }
     * restart: true when the host already holds maxChannelsPerHost sockets; nothing was added.
     */
    reloadSeats(args) {
      const run = reloadChain.then(() => applyReload(args));
      reloadChain = run.catch(() => {});
      return run;
    },
    servedAgents() {
      return new Map([...byAgent].map(([agent, seat]) => [agent, seat]));
    },
    // Stops every seat at once (no NEW send; a send Orca accepts meanwhile still advances the
    // cursor), then resolves when in-flight work has settled, or after drainMs. Callers release the
    // serve lock only after this, so no other server starts while a send from this one is still out.
    stop() {
      stopped = true;
      ac.abort();
      if (watchTimer) clearInterval(watchTimer);
      for (const seat of seats.values()) seat.stop?.();
      let timer;
      const cap = new Promise((resolve) => {
        timer = setTimeout(() => {
          log(`stop: in-flight sends or flight ticks still out after ${drainMs}ms; continuing (their results are fenced)`);
          resolve();
        }, drainMs);
        timer.unref?.();
      });
      const drained = Promise.allSettled([...[...seats.values()].map((s) => s.chain), ...flightTicks]).then(() => clearTimeout(timer));
      // A receipt on its way is waited for, 2 seconds at most (it is started only after the notice and the cursor).
      const receipts = () => Promise.allSettled([...seats.values()].map((s) => s.wake?.drainFor?.(STOP_WAIT_MS)));
      return Promise.race([drained, cap]).then(receipts);
    },
  };
  return service;
}
