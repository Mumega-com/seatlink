// mupot-seatlink for Orca — plugin entry.
//
// Event sources, and only these:
//   Mupot  hints that mail landed — the fleet channel (one socket per host) or, legacy, one
//          peek-only SSE stream per seat. Hints carry no message bodies.
//   Orca   agent.status.changed (plugin event)     -> a seat's turn ended (`done`) or started
// No interval timer polls Mupot or Orca. The only timers are reconnect backoff, the optional
// channel keepalive (every 60 s by default; fleets.json channel_keepalive_ms, 0 turns it off) and the serve-lock check
// (lib/serve-lock.mjs).
//
// One server per host, by static config: with fleets.json "serve": "launchd" this plugin never
// serves (the LaunchAgent running run-headless.mjs does) and touches no lock. Otherwise it serves
// as before. The startup guard is opt-in ("serve_lock": true): then, if it finds another live
// server, the plugin stays idle until its next activation. Without it there is no lock at all.
// Nothing here polls for, or takes over, another server's lock.
//
// Each activation owns its own lock, service and guard. Activations in one process are serialized:
// a new one first retires the earlier one (stop its seats, drain, release its lock), after any
// still-pending activation ahead of it, and only then starts. onLost and deactivate stop only the
// activation they belong to.

import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import { createSeatlink } from "./lib/service.mjs";
import { buildConfig, listBots, slug } from "./lib/setup/init.mjs";
import { approveHereLine, checkPluginModeBlockers, handbackGuidance, openVerifiedUrl, preparePairing, recheckConfigBeforeSave, resolveManagedFleetSeats, seatsRefused } from "./lib/setup/connect.mjs";
import { serviceStatus } from "./lib/setup/service-install.mjs";
import { runCommand } from "./lib/setup/version.mjs";
import { makeOrca, resolveOrcaCli } from "./lib/orca.mjs";
import { makeOrcaGate } from "./lib/orca-gate.mjs";
import { SIBLING_CONFIG, writeConfigFile } from "./lib/config-file.mjs";
import { handbackEnabled } from "./lib/host-identity.mjs";
import { MANAGED_BY, adoptRenamed, keptAsItWas, leftOutStopped, stoppedSeats } from "./lib/grant-seats.mjs";
import { hasManagedFleet } from "./lib/grant-watch.mjs";
import { LOG_FILE, STATE_DIR, appendLine, loadConfig, thisHost } from "./lib/state.mjs";
import { inspectServeLock, makeServeLock, guardServe, serveMode, serveLockEnabled } from "./lib/serve-lock.mjs";

// Nothing is started with an `orca` that has not answered like Orca (lib/orca-gate.mjs). The bot
// list is for the approval request (the real names, never seat labels).
function orcaOf(act, log) {
  const gate = makeOrcaGate({ cli: resolveOrcaCli(), log });
  act.gate = gate;
  return { orca: makeOrca({ exec: gate.exec }), listBots: () => listBots({ run: gate.run, orcaCli: "orca" }) };
}

// The current activation in this JS realm, shared across re-imports of this module.
const REALM = (globalThis[Symbol.for("mupot-seatlink.activation")] ??= { current: null, tail: null });
// The activation this module instance created; deactivate() retires only that one.
let mine = null;

function makeActivation(log) {
  const act = { id: crypto.randomUUID(), service: null, guard: null, idleReason: "starting", retiring: null, chained: null, lostDrain: null, reloadDrain: null };
  act.retire = () => {
    if (act.retiring) return act.retiring;
    const early = act.service;
    act.service = null;
    act.idleReason = "deactivated";
    act.retiring = (async () => {
      // Keep this activation's place in the chain: retirement completes only after its own wait for
      // the activations ahead of it (start() then sees `retiring` and does not start). Otherwise a
      // successor could try the lock while a predecessor still holds it, and refuse for good.
      await act.chained?.catch(() => {});
      await act.reloadDrain?.catch(() => {});
      const s = early ?? act.service;
      act.service = null;
      // Stop seats (no new sends) and drain in-flight ones, still holding the lock. That includes a
      // drain the loss handler or an in-flight reloadInPlace started.
      await Promise.allSettled([s?.stop(), act.lostDrain, act.reloadDrain]);
      act.guard?.stop(); // then release the lock
      act.guard = null;
      if (REALM.current === act) REALM.current = null;
      log(`activation ${act.id.slice(0, 8)}: stopped`);
    })();
    return act.retiring;
  };
  return act;
}

function start(act, config, log, overrides = null) {
  if (act.retiring) return; // retired before it could start
  if (serveMode(config) === "launchd") {
    act.idleReason = config.serve === "headless"
      ? 'fleets.json "serve": "headless" — the background service (seatlink service install) serves this host'
      : 'fleets.json "serve": "launchd" — the LaunchAgent serves this host';
    log(`${act.idleReason}; this plugin never serves`);
    return;
  }
  const extraOpts = {
    ...(overrides?.fetchImpl ? { fetchImpl: overrides.fetchImpl } : {}),
    ...(overrides?.WebSocketImpl ? { WebSocketImpl: overrides.WebSocketImpl } : {}),
    ...(overrides?.hostName ? { host: overrides.hostName } : {}),
    ...(overrides?.listBots ? { listBots: overrides.listBots } : {}),
  };
  if (!serveLockEnabled(config)) {
    // Default (no "serve_lock": true): serve exactly as 0.1.12, with no lock file and no mutex.
    try {
      const own = orcaOf(act, log);
      act.service = createSeatlink({ config, log, listBots: own.listBots, ...extraOpts, orca: overrides?.orca ?? own.orca });
    } catch (e) {
      act.idleReason = `start failed (${e.message})`;
      log(`start failed: ${e.message}`);
      return;
    }
    act.idleReason = null;
    act.service.start().catch((e) => log(`start failed: ${e.message}`));
    return;
  }
  const lock = makeServeLock({
    role: "orca-plugin",
    log,
    ...(overrides?.stateDir ? { file: path.join(overrides.stateDir, "serve.lock") } : {}),
  });
  let startFailed = false;
  act.guard = guardServe({
    lock,
    log,
    onServe: () => {
      try {
        const own = orcaOf(act, log);
        act.service = createSeatlink({ config, log, listBots: own.listBots, fence: () => lock.verify(), ...extraOpts, orca: overrides?.orca ?? own.orca });
      } catch (e) {
        // Never sit on the lock without serving.
        act.idleReason = `start failed (${e.message})`;
        log(`start failed: ${e.message} — serve lock released`);
        act.service = null;
        if (act.guard) act.guard.stop();
        else startFailed = true; // still inside guardServe(): stopped right after it returns
        return;
      }
      act.idleReason = null;
      // Streams run in the background; activate must return promptly for the host's ready timeout.
      act.service.start().catch((e) => log(`start failed: ${e.message}`));
    },
    onRefused: (h) => {
      act.idleReason = `${h?.role ?? "another seatlink"} pid ${h?.pid ?? "?"} serves this host`;
    },
    // Only this activation's own service.
    // The drain is kept on the activation, so retirement awaits it before releasing the lock.
    onLost: () => {
      act.idleReason = "serve lock lost";
      const s = act.service;
      act.service = null;
      act.lostDrain = s?.stop() ?? null;
      return act.lostDrain;
    },
  });
  if (startFailed) {
    act.guard.stop();
    act.guard = null;
  }
}

export default async function activate(ctx, overrides = null) {
  const log = (msg) => {
    const line = `[${new Date().toISOString()}] ${msg}`;
    ctx.log(line);
    try {
      appendLine(LOG_FILE, line);
    } catch {
      // logging must never break delivery
    }
  };
  const act = makeActivation(log);
  const prev = REALM.current;
  REALM.current = act;
  mine = act;

  let config = null;
  try {
    config = loadConfig();
  } catch (e) {
    // Still retire the earlier activation below: this one is now current, so leaving the old one
    // serving would orphan it (no later activation or deactivate() would ever stop it).
    act.idleReason = `config unreadable (${e.message})`;
    log(`start failed: ${e.message}`);
  }

  ctx.events.on("agent.status.changed", (payload) => act.service?.onAgentStatus(payload));
  ctx.commands.register("status", async () => {
    if (!act.service) {
      await ctx.host.call("notifications.show", { title: "Mupot Seatlink", body: `not serving: ${act.idleReason ?? "starting"}` }).catch(() => {});
      return [];
    }
    const rows = act.service.status();
    const wrong = act.gate?.problem();
    const body = (wrong ? `${wrong}\n` : "") + rows.map((r) => `${r.seat}: ${r.mode} auth=${r.auth_mode} ${r.via}=${r.transport} weld=${r.weld} agent=${r.agent} pending=${r.pending}${r.unread === null ? "" : ` unread=${r.unread}`}`).join("\n");
    await ctx.host.call("notifications.show", { title: "Mupot Seatlink", body: body.slice(0, 1000) || "no seats" }).catch(() => {});
    return rows;
  });

  // Safely reload/start this activation's in-process service after persisting plugin config.
  const reloadInPlace = (nextConfig) => {
    if (act.retiring || REALM.current !== act) {
      return Promise.resolve({ started: false, reason: act.idleReason ?? "deactivated" });
    }
    const prevTail = REALM.tail ?? Promise.resolve();
    const prevReload = act.reloadDrain;
    const job = prevTail
      .catch(() => {})
      .then(async () => {
        if (act.retiring || REALM.current !== act) {
          return { started: false, reason: act.idleReason ?? "deactivated" };
        }
        const existing = act.service;
        act.service = null;
        await Promise.allSettled([existing?.stop(), act.lostDrain]);
        if (act.retiring || REALM.current !== act) {
          return { started: false, reason: act.idleReason ?? "deactivated" };
        }
        act.guard?.stop();
        act.guard = null;
        start(act, nextConfig, log, overrides);
        return { started: Boolean(act.service), reason: act.idleReason };
      });
    act.reloadDrain = Promise.allSettled([prevReload, job]);
    REALM.tail = job.catch(() => {});
    return job;
  };

  ctx.commands.register("connect", async (opts = {}) => {
    const notify = (body) => ctx.host.call("notifications.show", { title: "Mupot Seatlink", body: String(body).slice(0, 1000) }).catch(() => {});
    const safeOpts = opts && typeof opts === "object" ? opts : {};
    const urlOpt = typeof safeOpts.url === "string" ? safeOpts.url : (safeOpts.url === undefined ? undefined : "");
    const tenantOpt = typeof safeOpts.tenant === "string" ? safeOpts.tenant : (safeOpts.tenant === undefined ? undefined : "");
    const env = overrides?.env ?? process.env;
    const stateDir = overrides?.stateDir ?? STATE_DIR;
    const checkLock = overrides?.inspectServeLock ?? inspectServeLock;
    // Honor single-server serve.lock invariant before network calls when not in headless-standby mode.
    if (!config || serveMode(config) !== "launchd") {
      const lockState = checkLock({ file: path.join(stateDir, "serve.lock") });
      if (lockState.held && lockState.holder?.role !== "orca-plugin") {
        const body = `Another seatlink server (${lockState.holder?.role ?? "headless"} pid ${lockState.holder?.pid ?? "?"}) holds serve.lock. Keep only one server (disable the plugin or run \`seatlink service uninstall\`).`;
        await notify(body);
        return { ok: false, reason: "serve_lock_held", what: body };
      }
    }

    const pairDeps = {
      run: overrides?.run ?? runCommand,
      orcaCli: overrides?.orcaCli ?? resolveOrcaCli(),
      platform: overrides?.platform ?? process.platform,
      home: overrides?.home ?? os.homedir(),
      env,
      uid: overrides?.uid ?? process.getuid?.(),
      siblingConfig: overrides?.siblingConfig ?? SIBLING_CONFIG,
      fetchImpl: overrides?.fetchImpl ?? globalThis.fetch,
      nodeVersion: overrides?.nodeVersion ?? process.version,
      hostName: overrides?.hostName ?? (env.ORCA_SEATLINK_HOST || thisHost()),
      ...(overrides?.serviceStatus ? { serviceStatus: overrides.serviceStatus } : {}),
      ...(overrides?.findOtherServers ? { findOtherServers: overrides.findOtherServers } : {}),
    };

    const prep = await preparePairing({ url: urlOpt, tenant: tenantOpt }, pairDeps);
    if (!prep.ok) {
      const body = `${prep.what}${prep.todo ? `\n${prep.todo}` : ""}`;
      await notify(body);
      return { ok: false, reason: prep.code, what: prep.what, todo: prep.todo };
    }

    const headlessOwned = Boolean(prep.old && serveMode(prep.old) === "launchd");

    const openApproval = async () => {
      const openFn = overrides?.openBrowser ?? ((url) => openVerifiedUrl(url, { platform: pairDeps.platform, run: pairDeps.run }));
      return safeOpts.noOpen === true ? { ok: false } : openFn(prep.approval.url);
    };
    // An approved computer in plugin mode saves what it may wake now, and names the rest below.
    const enrolled = prep.lookup.ok && Array.isArray(prep.lookup.granted);
    if (prep.approval?.ok && (headlessOwned || !enrolled)) {
      // The background service only follows the fleet seatlink manages (lib/grant-watch.mjs).
      const followed = headlessOwned && hasManagedFleet(prep.old, prep.host);
      let nextStep = 'Approval is pending. After tapping Approve in your browser, run "Mupot Seatlink: Connect this computer" again to save your bots and start serving.';
      if (headlessOwned && !followed) nextStep = "The background service does not follow approvals with this config: after approving, run `seatlink connect` in a terminal.";
      else if (followed && enrolled) {
        const st = await (pairDeps.serviceStatus ?? serviceStatus)(pairDeps);
        nextStep = approveHereLine({ pickedUp: st.running === true && prep.old.grant_reload !== true });
      }
      else if (followed) nextStep = "Approval is pending. Once approved in your browser, the background service handles serving.";
      else if (prep.lookup.ok) nextStep = "This mupot does not say which bots this computer may wake, so nothing was saved.";
      const body = `Open this link to approve ${prep.host}:\nCode: ${prep.approval.code}\n${prep.approval.url}\n${nextStep}`;
      await notify(body);
      const opened = await openApproval();
      return {
        ok: true,
        status: "pending",
        saved: false,
        serving: false,
        code: prep.approval.code,
        url: prep.approval.url,
        requestId: prep.approval.requestId,
        openedBrowser: opened.ok === true,
      };
    }

    if (headlessOwned) {
      const granted = prep.lookup.granted ?? [];
      const anyOff = granted.some((g) => !handbackEnabled(g));
      const hbLine = granted.length === 0
        ? "No bots granted yet."
        : anyOff
          ? handbackGuidance(prep.api)
          : "Task handback: on.";
      const body = `${prep.host} is approved (${granted.length} approved bot${granted.length === 1 ? "" : "s"}). Served by the background service (plugin stays idle). Code: ${prep.localCode}\n${hbLine}${prep.addBotsNote ? `\n${prep.addBotsNote}` : ""}`;
      await notify(body);
      return {
        ok: true,
        status: "approved",
        mode: "headless",
        saved: false,
        serving: false,
        code: prep.localCode,
        hostAgentId: prep.lookup.hostAgentId,
        grantedCount: granted.length,
        handback: granted.length > 0 && !anyOff ? "on" : "off",
        ...(prep.addBotsNote ? { addBotsNote: prep.addBotsNote } : {}),
      };
    }

    // Plugin mode: verify no foreign/unknown/running/enabled background service owns this computer,
    // persist the approved managed fleet (preserving any disabled seats), and activate serving.
    const blocker = await checkPluginModeBlockers({ deps: pairDeps, stateDir, checkLock });
    if (blocker.blocked) {
      const body = `${blocker.what}${blocker.todo ? `\n${blocker.todo}` : ""}`;
      await notify(body);
      return { ok: false, reason: blocker.code, what: blocker.what, todo: blocker.todo };
    }

    // Re-read fleets.json from disk immediately before writing paired seats (after async plugin
    // checks), failing closed on corrupt JSON or concurrent repointing while preserving any
    // concurrent `enabled: false` seat disables and compatible non-managed fleets.
    const fresh = recheckConfigBeforeSave({
      deps: pairDeps,
      initialConfig: prep.old,
      api: prep.api,
      tenant: prep.tenant,
      host: prep.host,
      keyFile: prep.keyFile,
      disallowHeadlessSwitch: true,
    });
    if (!fresh.ok) {
      const body = `${fresh.what}${fresh.todo ? `\n${fresh.todo}` : ""}`;
      await notify(body);
      return { ok: false, reason: fresh.code, saved: false, serving: false, what: fresh.what, todo: fresh.todo };
    }
    const freshOld = adoptRenamed(fresh.config, { host: prep.host, hostAgentId: prep.lookup.hostAgentId });
    const freshPrev = (freshOld?.fleets ?? []).find((f) => f.managed_by === MANAGED_BY && (!f.host || f.host === prep.host)) ?? null;

    const { bots, disabledSeats, byAgentId, unclear } = resolveManagedFleetSeats({
      oldConfig: freshOld,
      host: prep.host,
      granted: prep.lookup.granted,
      stopped: prep.lookup.stopped,
      listedBots: prep.listed.bots,
    });
    const fleetName = freshPrev?.name ?? `seatlink-${slug(prep.host)}`;
    const { config: nextConfig } = buildConfig({
      old: freshOld,
      api: prep.api,
      tenant: prep.tenant,
      host: prep.host,
      hostId: prep.lookup.hostAgentId,
      keyFile: prep.keyFile,
      bots,
      fleetName,
      service: false,
      // A seat that is being asked for stays in the file: the approval is for it.
      disabledSeats: [...disabledSeats, ...(prep.approval?.ok ? seatsRefused(freshOld, { host: prep.host, lookup: prep.lookup, refusals: prep.refusals }, "not_granted").filter((s) => freshPrev?.seats?.includes(s)) : [])],
      stopped: stoppedSeats(freshOld, { host: prep.host, granted: prep.lookup.granted, stopped: prep.lookup.stopped }),
    });
    delete nextConfig.serve;
    nextConfig.serve_lock = true;
    writeConfigFile(prep.loc.file, nextConfig);
    config = nextConfig;

    const reloaded = await reloadInPlace(nextConfig);
    if (!reloaded.started) {
      const body = `Saved ${prep.loc.file}, but plugin could not start serving: ${reloaded.reason ?? "unknown"}.`;
      await notify(body);
      return {
        ok: false,
        reason: "plugin_start_failed",
        saved: true,
        serving: false,
        configFile: prep.loc.file,
        what: body,
      };
    }

    const anyOff = bots.some((b) => !handbackEnabled(byAgentId.get(b.agent_id)));
    const hbLine = bots.length === 0
      ? (disabledSeats.length > 0 ? `${disabledSeats.length} seat(s) remain locally disabled.`
        : prep.lookup.granted?.length ? "No bot is woken yet: nothing mupot grants matches one bot here. Run `seatlink doctor`." : "No active bots granted yet.")
      : anyOff
        ? handbackGuidance(prep.api)
        : "Task handback: on.";
    const notApproved = prep.approval?.ok ? prep.pendingBots.map((b) => b.name) : [];
    // One request holds 16 bots: only those are named beside its link.
    const inRequest = prep.approval?.sent?.botIds?.length ? prep.pendingBots.filter((b) => prep.approval.sent.botIds.includes(b.id)).map((b) => b.name) : notApproved;
    const more = notApproved.length - inRequest.length;
    const restLine = (notApproved.length
      ? `\nNot approved yet: ${inRequest.join(", ")}. Approve at ${prep.approval.url} (Code: ${prep.approval.code}), then run "Mupot Seatlink: Connect this computer" again.${more > 0 ? ` ${more} more ${more === 1 ? "bot is" : "bots are"} not in this request; the next run asks for ${more === 1 ? "it" : "them"}.` : ""}`
      : "") + unclear.map((k) => `\n${keptAsItWas(k.name)}`).join("")
      + leftOutStopped(freshOld, { host: prep.host, granted: prep.lookup.granted, stopped: prep.lookup.stopped, bots: prep.listed.bots, served: bots }).map((l) => `\n${l}`).join("");
    const body = `${prep.host} is connected and serving ${bots.length} bot${bots.length === 1 ? "" : "s"}${bots.length ? ` (${bots.map((b) => b.name).join(", ")})` : ""}. Code: ${prep.localCode}${restLine}\n${hbLine}${prep.addBotsNote ? `\n${prep.addBotsNote}` : ""}`;
    await notify(body);
    const opened = notApproved.length ? await openApproval() : null;
    return {
      ok: true,
      status: "approved",
      ...(opened ? { notApproved, url: prep.approval.url, requestId: prep.approval.requestId, openedBrowser: opened.ok === true } : {}),
      mode: "plugin",
      saved: true,
      serving: true,
      configFile: prep.loc.file,
      code: prep.localCode,
      hostAgentId: prep.lookup.hostAgentId,
      grantedCount: bots.length,
      seats: bots.map((b) => b.name),
      handback: bots.length > 0 && !anyOff ? "on" : "off",
      ...(prep.addBotsNote ? { addBotsNote: prep.addBotsNote } : {}),
    };
  });

  // Activations are serialized: each one starts only after every earlier activation has started
  // (or given up) and the previous one has been retired (seats stopped, drained, lock released).
  // So a burst of activations during a drain always ends with the last one serving.
  const before = REALM.tail ?? Promise.resolve();
  if (prev) {
    log(`activation ${act.id.slice(0, 8)}: an earlier activation is still active; stopping it${config ? " before starting" : ""}`);
    if (config) act.idleReason = "waiting for the earlier activation to stop";
  }
  act.chained = before
    .then(() => prev?.retire())
    .then(() => {
      if (config) start(act, config, log, overrides);
    })
    .catch((e) => log(`activation ${act.id.slice(0, 8)}: start failed: ${e.message}`));
  REALM.tail = act.chained;
  // Nothing to drain: finish starting before returning, as before. Otherwise do not block the host.
  if (!prev) await act.chained;
}

// Stop this module's own activation: seats first (no new sends), drain, then release its lock.
export async function deactivate() {
  const act = mine;
  mine = null;
  await act?.chained;
  await act?.retire();
}
