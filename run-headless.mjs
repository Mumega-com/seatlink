// Runs the seatlink service without Orca's plugin host (for a headless `orca serve`).
// No agent.status events arrive here, so while mail is pending we probe the seat's terminal and
// report `done` once it is idle. Nothing is polled when no mail is pending. The probe itself lives
// in lib/probe.mjs (stale-handle recovery, and it never reports a turn it overlapped). With flight
// reporting on, Orca's worker list is read on a timer (flight_tick_ms) for the same reason: no events.
// One server per host: with fleets.json "serve": "launchd" the Orca plugin never serves and this
// runner is the only server. The startup guard (lib/serve-lock.mjs) is OPT-IN with top-level
// "serve_lock": true: then a refused start exits 75 and launchd KeepAlive retries it. Without it
// (the default, e.g. a server) this runner behaves exactly as 0.1.12: no lock file, no mutex, no exit 75.
// First: on a Node older than 22 this exits 0 with a clear message, before any module below loads.
import "./lib/node-guard.mjs";
import os from "node:os";
import path from "node:path";
import { createSeatlink, herdrServedUuids } from "./lib/service.mjs";
import { makeOrca } from "./lib/orca.mjs";
import { makeRegistry } from "./lib/registry.mjs";
import { probeSeats } from "./lib/probe.mjs";
import { makeStatusReporter, clampStatusInterval } from "./lib/status.mjs";
import { makeOrcaMailBridge } from "./lib/orcamail.mjs";
import { makeOperatorNotifier } from "./lib/operator-notify.mjs";
import { makeAlerter } from "./lib/alerts.mjs";
import { resolveHerdrSeatsFile, resolveNotifyScript } from "./lib/local-paths.mjs";
import { makeSpool } from "./lib/spool.mjs";
import { clampFlightTick } from "./lib/flights.mjs";
import { LOG_FILE, appendLine, loadConfig } from "./lib/state.mjs";
import { makeServeLock, guardServe, serveLockEnabled } from "./lib/serve-lock.mjs";
import { makeHealthWriter } from "./lib/health.mjs";
import { currentVersion } from "./lib/setup/version.mjs";
import { listBots } from "./lib/setup/init.mjs";
import { resolveOrcaCli } from "./lib/orca.mjs";
import { makeOrcaGate } from "./lib/orca-gate.mjs";
import { thisHost } from "./lib/state.mjs";
import { loadHostKey } from "./lib/channel.mjs";
import { abortableSleep } from "./lib/mupot.mjs";
import { createApprovalCache, makeApprovalReasonLog } from "./lib/approval-link.mjs";
import { hasManagedFleet, resolveGrantedSeats, watchGrants, describe as describeGrants, RESTART_CODE } from "./lib/grant-watch.mjs";
import { grantReloadEnabled, watchGrantReload } from "./lib/grant-reload.mjs";
import { makeUsageReporter } from "./lib/usage-report.mjs";
const log = (m) => { const l = `[${new Date().toISOString()}] ${m}`; console.log(l); try { appendLine(LOG_FILE, l); } catch {} };
const fileConfig = loadConfig();
// Nothing is started with an `orca` that has not answered like Orca (lib/orca-gate.mjs).
const gate = makeOrcaGate({ cli: resolveOrcaCli({ pathFirst: true }), log });
const orcaBots = () => listBots({ run: gate.run, orcaCli: "orca" });
// The fleet `seatlink init` manages gains, in memory, a seat per approved bot (lib/grant-watch.mjs).
let config = fileConfig;
// "grant_reload": true (off by default): grants are picked up while running, by explicit bot mapping
// only (lib/grant-reload.mjs). Off: exactly 0.2.6 (bots found by name, a restart on a new grant).
const reload = grantReloadEnabled(fileConfig);
const lock = serveLockEnabled(config) ? makeServeLock({ role: "headless", log }) : null;
let guard = null;
let service = null;
// Every timer below STARTS its pass only while not stopping and, with the lock on, while it
// verifies. That is an entry check only. Seat sends and flight ticks are also fenced mid-way and
// drained on stop (lib/service.mjs). The Orca mail bridge and alert spool passes are NOT: they get
// no stop or fence signal, and stop() does not wait for them. A pass already past its entry check
// (for example waiting on an inbox read or an earlier send) can still make later requests and
// state writes after a stop or a lost lock, until the process exits. Known limit of the opt-in
// guard (#35); both slices are off unless configured.
let stopping = false;
const fenced = () => stopping || (lock !== null && !lock.verify());
if (lock) {
  // Stop every seat (no new sends), drain in-flight seat sends and flight ticks while still holding
  // the lock, release, exit. Mail-bridge and spool passes are not drained (see above).
  for (const s of ["SIGTERM", "SIGINT"]) process.on(s, async () => { stopping = true; await service?.stop(); guard?.stop(); process.exit(0); });
  process.on("exit", () => lock.release()); // also on exit(1)/exit(75): never leave a lock behind
  // A runner that holds the lock but cannot serve exits instead of sitting on it.
  const serveOrExit = () => { try { serve()?.catch?.((e) => { log(`start failed: ${e.message}`); process.exit(1); }); } catch (e) { log(`start failed: ${e.message}`); process.exit(1); } };
  guard = guardServe({
    lock, log, onServe: serveOrExit,
    onRefused: () => process.exit(75),
    onLost: async () => { stopping = true; log("serve lock lost — draining, then exiting"); await service?.stop(); process.exit(75); },
  });
} else {
  // Default: exactly as 0.1.12.
  for (const s of ["SIGTERM", "SIGINT"]) process.on(s, () => { service?.stop(); process.exit(0); });
  serve()?.catch?.((e) => { log(`start failed: ${e.message}`); process.exit(1); });
}

// A config without a `seatlink init` fleet on this computer is served at once, exactly as before.
// With one, the runner first asks mupot which bots it may wake (one signed request).
function serve() {
  const host = thisHost();
  if (!hasManagedFleet(fileConfig, host)) return startServing(null, null);
  const grantDeps = { host, fetchImpl: fetch, approvals: createApprovalCache(), reasonLog: makeApprovalReasonLog(log), listBots: orcaBots };
  // The approval link is asked for in the background: serving never waits for it.
  return resolveGrantedSeats({ config: fileConfig, ...grantDeps, deferApproval: true, explicit: reload }).then(
    (granted) => {
      config = granted.config;
      const line = describeGrants(granted);
      if (line) log(line);
      startServing(granted, grantDeps);
      granted.approvalPending?.then((approval) => {
        granted.approval = approval;
        const withLink = approval ? describeGrants(granted) : null;
        if (withLink && withLink !== line) log(withLink);
        if (granted.state === "waiting" && granted.reason === "not_enrolled") grantDeps.reasonLog(approval);
      });
    },
    (e) => {
      log(`bot lookup skipped: ${e?.code ?? e?.name ?? "error"}`);
      startServing(null, null);
    },
  );
}

function startServing(granted, grantDeps) {
  const orca = makeOrca({ exec: gate.exec });
  // The runner has always read the neutral roster path, so it takes no older fallback (legacy: false).
  const HERDR_ROSTER = resolveHerdrSeatsFile({ config, log, legacy: false });
  const notifyOperator = makeOperatorNotifier({ script: resolveNotifyScript({ config, log }) });
  const approvals = grantDeps?.approvals ?? createApprovalCache();
  service = createSeatlink({ config, orca, log, approvals, listBots: orcaBots, herdrUuids: () => herdrServedUuids(HERDR_ROSTER), alerter: makeAlerter({ log, notify: notifyOperator }), ...(lock ? { fence: () => lock.verify() } : {}) });
  const registry = makeRegistry({ orca });
  // service-status.json for `seatlink doctor` (lib/health.mjs): local, no secrets, written only
  // while this runner serves (not while fenced) and at most once a minute unless a seat changed.
  // Usage reports (off unless "usage_report": true): a timer, an Orca read and a request of their own
  // (lib/usage-report.mjs). No seat, channel or cursor is touched, and a failure stays in there.
  const usage = config.usage_report === true ? makeUsageReporter({ config, host: thisHost(), orca, log, service, blocked: fenced }) : null;
  const health = makeHealthWriter({ service, version: currentVersion(), problem: gate.problem, usage: () => usage?.status() });
  const writeHealth = () => { try { if (!fenced()) health.tick(); } catch (e) { log(`status snapshot not written: ${e.code ?? e.message}`); } };
  // `seatlink connect` waits a few seconds for this report to say that a stream is open: for the
  // first 30 s it is looked at every 2 s (still written only when something changed).
  const watchStart = () => {
    let looks = 0;
    const timer = setInterval(() => {
      if (!stopping) writeHealth();
      if (stopping || ++looks >= 15) clearInterval(timer);
    }, 2000);
    timer?.unref?.();
  };
  service.start().then(() => { writeHealth(); watchStart(); usage?.start(); }, (e) => { log(`start failed: ${e.message}`); process.exit(1); });
  const api = config.mupot_api_url || "https://mupot.mumega.com";
  // Slice 2 (off per seat/fleet unless status_report:true): terminal state recorded locally, never sent to mupot. status_interval_ms >= 300000 enables the
  // periodic probe of idle seats; unset or 0 reports only from probes that already run.
  const status = { reporter: makeStatusReporter({ log }), intervalMs: clampStatusInterval(config.status_interval_ms) };
  setInterval(() => { if (!fenced()) { void gate.orca(); probeSeats({ service, registry, orca, log, status }); writeHealth(); } }, 20000);

  // Slice 1 (off unless orca_mail_bridge:true on the fleet or seat). Live seats only send.
  // Fenced at pass entry only: not mid-pass, not drained on stop.
  const bridge = makeOrcaMailBridge({ orca, api, log, notifyOperator });
  const mailMs = Math.max(Number(config.orca_mail_interval_ms) || 60000, 15000);
  let mailBusy = false;
  setInterval(async () => {
    if (mailBusy || fenced()) return;
    mailBusy = true;
    try {
      for (const seat of service.seats.values()) {
        const t = registry.lookup(seat.name);
        const tokenFile = seat.spec.orca_mail_token_file || seat.spec.mupot_token_file;
        if (!seat.opts.orcaMail || !t) continue;
        try {
          await bridge.pass({ seat: seat.name, handle: t.handle, agent: seat.agent, tokenFile, live: seat.live });
        } catch {
          log(`${seat.name}: orca mail pass error; retained state needs inspection`);
        }
      }
    } catch (e) {
      log(`orca mail pass error: ${e.message}`);
    } finally {
      mailBusy = false;
    }
  }, mailMs);

  // Flight reporting (off unless a fleet has flight_reporting:true). The plugin host ticks flights on
  // agent.status.changed; here no such event arrives, so a worker that started or settled after
  // startup would never be reported. Tick on a timer instead: flight_tick_ms, default 20000, min 5000.
  if (service.flightsEnabled) setInterval(() => { if (!fenced()) service.tickFlights(); }, clampFlightTick(config.flight_tick_ms));

  // Slice 3 (off unless alert_spool is configured). Fenced at pass entry only: not mid-pass, not
  // drained on stop.
  const sp = config.alert_spool;
  if (sp?.dir && sp.to_agent && sp.token_file) {
    const spool = makeSpool({ dir: sp.dir, toAgent: sp.to_agent, tokenFile: sp.token_file, api, log, uid: process.getuid?.() });
    let spoolBusy = false;
    setInterval(async () => {
      if (spoolBusy || fenced()) return;
      spoolBusy = true;
      try {
        await spool.pass();
      } catch (e) {
        log(`alert spool pass error: ${e.message}`);
      } finally {
        spoolBusy = false;
      }
    }, Math.max(Number(sp.interval_ms) || 10000, 2000));
  }
  // grant_reload: for the life of the service, newly granted agents are added and revoked ones taken
  // away while it runs; bots not granted yet are asked for. Only past mupot's socket cap does it
  // restart once (lib/service.mjs MAX_CHANNELS_PER_HOST).
  if (granted && granted.state !== "unmanaged" && reload) {
    const stopWatch = new AbortController();
    let said = describeGrants(granted);
    const askDoor = async (bots) => {
      const fleet = (fileConfig.fleets ?? []).find((f) => f.managed_by === "seatlink init" && (!f.host || f.host === grantDeps.host));
      const key = fleet?.host_key_file ? loadHostKey(fleet.host_key_file) : null;
      if (!key) return null;
      return grantDeps.approvals.ask({ api: fileConfig.mupot_api_url || "https://mupot.mumega.com", tenant: fileConfig.mupot_tenant, key, computer: grantDeps.host, bots, fetchImpl: grantDeps.fetchImpl });
    };
    watchGrantReload({
      fileConfig, host: grantDeps.host, service, log, signal: stopWatch.signal, sleep: abortableSleep, current: granted, askDoor,
      resolve: () => resolveGrantedSeats({ config: fileConfig, ...grantDeps, explicit: true }),
      onPass: (res) => {
        // While waiting for approval: the same lines as before, once per change.
        if (res?.state === "waiting" && res.reason === "not_enrolled") grantDeps.reasonLog(res.approval);
        if (res?.state === "approved") return;
        const line = res ? describeGrants(res) : null;
        if (line && line !== said) log(line);
        said = line;
      },
      onRestart: async () => {
        if (fenced()) return;
        stopping = true;
        await service?.stop();
        process.exit(RESTART_CODE);
      },
    }).catch((e) => log(`grant reload stopped: ${e?.code ?? e?.name ?? "error"}`));
    for (const sig of ["SIGTERM", "SIGINT"]) process.once(sig, () => stopWatch.abort());
  }
  // Waiting for approval or for the first bot: when mupot approves new bots, restart to wake them.
  if (granted && granted.state !== "unmanaged" && !reload) {
    const stopWatch = new AbortController();
    watchGrants({
      config: fileConfig, current: granted, ...grantDeps, log, signal: stopWatch.signal, sleep: abortableSleep,
      transports: () => new Map([...service.seats.values()].map((s) => [s.agent, s.transport])),
      onChange: async (res) => {
        if (fenced()) return;
        log(res.why ?? `mupot approved ${res.added.length ? res.added.join(", ") : "new bots"}: restarting to wake them`);
        stopping = true;
        await service?.stop();
        process.exit(RESTART_CODE); // the systemd unit and the LaunchAgent restart a non-zero exit
      },
    }).catch((e) => log(`bot lookup stopped: ${e?.code ?? e?.name ?? "error"}`));
    for (const sig of ["SIGTERM", "SIGINT"]) process.once(sig, () => stopWatch.abort());
  }

}
