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
import { openFleetChannel, loadHostKey, DEFAULT_KEEPALIVE_MS } from "./channel.mjs";
import { waitForHostId } from "./host-identity.mjs";
import { approvalBotNames, createApprovalCache, makeApprovalReasonLog, waitingWordsFor } from "./approval-link.mjs";
import * as stateMod from "./state.mjs";
import { makeAlerter, ALERT_NOTIFY_ENV } from "./alerts.mjs";
import { makeFlightReporter, clampFailedGrace } from "./flights.mjs";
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
}) {
  const api = config.mupot_api_url || "https://mupot.mumega.com";
  const seats = new Map();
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
  const seenUuid = new Set();

  for (const fleet of config.fleets) {
    if (fleet.host && fleet.host !== host) {
      // One bridge per machine, serving only its own fleets. Said out loud: a wrong host name
      // would otherwise make a whole fleet silently deaf.
      log(`fleet ${fleet.name}: host ${fleet.host} is not this machine (${host}) — not served here`);
      continue;
    }
    const wantLive = fleet.mode === "live";
    for (const spec of fleet.seats || []) {
      if (spec.enabled === false) continue;
      if (seenUuid.has(spec.mupot_agent_id)) {
        log(`${spec.seat}: agent ${spec.mupot_agent_id} already served by another seat entry — skipped (one consumer per UUID)`);
        continue;
      }
      seenUuid.add(spec.mupot_agent_id);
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
      // Opt-in features, off unless the fleet or the seat says true (seat overrides fleet).
      const opt = (k) => (spec[k] !== undefined ? spec[k] === true : fleet[k] === true);
      seat.opts = { orcaMail: opt("orca_mail_bridge"), statusReport: opt("status_report") };
      seat.via = auth.transport;
      seat.hostIdentity = { hostAgentId: fleet.host_agent_id ?? null, keyFile: fleet.host_key_file ?? null };
      seats.set(spec.seat, seat);
    }
  }

  // Flight reporting (opt-in): a fleet with flight_reporting:true signs as its host identity. The
  // flight_agent_id is sent as a HINT naming the seat; mupot refuses unless a live seat_event_grants row binds this host to it.
  let flights = flightReporter;
  if (!flights) {
    const f = config.fleets.find((x) => x.flight_reporting === true && x.flight_agent_id && (!x.host || x.host === host));
    const key = f?.host_key_file ? loadHostKey(f.host_key_file) : null;
    if (f && key && f.host_agent_id && config.mupot_tenant && orca.listWorkers) {
      // Task reads (a dispatch that reads failed with no outcome is checked against its mupot tasks) sign with
      // this same host key through mupot's task-status door (0.2.4): no token file, no new grant.
      flights = makeFlightReporter({ orca, api, tenant: config.mupot_tenant, hostAgentId: f.host_agent_id, key, agentId: f.flight_agent_id, store: state.flightStore ?? stateMod.flightStore, log, fetchImpl, failedGraceMs: clampFailedGrace(config.flight_failed_grace_ms), fence });
    } else if (f) log(`fleet ${f.name}: flight_reporting is on but host key, host_agent_id, flight_agent_id, tenant or orca worker listing is missing — flights not reported`);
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
      const since = (seat) => (seat.live ? state.getCursor(seat.agent) : 0);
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
        const byAgent = new Map(g.seats.map((s) => [s.agent, s]));
        const key = g.keyFile ? loadHostKey(g.keyFile) : null;
        const open = (hostAgentId) =>
          openFleetChannel({
            api,
            identity: hostAgentId && key && config.mupot_tenant ? { tenant: config.mupot_tenant, hostAgentId, key } : null,
            seats: g.seats.map((s) => ({ agent: s.agent, spec: s.spec, since: () => since(s) })),
            onHints: (agent, hints) => byAgent.get(agent)?.onHints(hints),
            onBacklog: (agent, b) => {
              const s = byAgent.get(agent);
              if (s) s.unread = b.unread;
            },
            onState: (agent, st) => {
              const s = byAgent.get(agent);
              if (s) s.setTransport(st);
            },
            log,
            signal: ac.signal,
            fetchImpl,
            WebSocketImpl,
            keepaliveMs: Number(config.channel_keepalive_ms ?? DEFAULT_KEEPALIVE_MS),
          });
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
            const bots = approvalBotNames({ seats: g.seats.map((s) => s.spec), listed: await listBots().catch(() => ({ ok: false })) });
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
    tickFlights() {
      return tickFlights();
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
      return Promise.race([drained, cap]);
    },
  };
  return service;
}
