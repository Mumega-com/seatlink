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
import { createSeatlink } from "./lib/service.mjs";
import { listBots } from "./lib/setup/init.mjs";
import { runCommand } from "./lib/setup/version.mjs";
import { makeOrca, resolveOrcaCli } from "./lib/orca.mjs";
import { LOG_FILE, appendLine, loadConfig } from "./lib/state.mjs";
import { makeServeLock, guardServe, serveMode, serveLockEnabled } from "./lib/serve-lock.mjs";

// The Orca bots on this computer, for the approval request (the real names, never seat labels).
const orcaBots = () => listBots({ run: runCommand, orcaCli: resolveOrcaCli() });

// The current activation in this JS realm, shared across re-imports of this module.
const REALM = (globalThis[Symbol.for("mupot-seatlink.activation")] ??= { current: null, tail: null });
// The activation this module instance created; deactivate() retires only that one.
let mine = null;

function makeActivation(log) {
  const act = { id: crypto.randomUUID(), service: null, guard: null, idleReason: "starting", retiring: null, chained: null, lostDrain: null };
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
      const s = early ?? act.service;
      act.service = null;
      // Stop seats (no new sends) and drain in-flight ones, still holding the lock. That includes a
      // drain the loss handler started: a lock check that failed transiently does not end the sends.
      await Promise.allSettled([s?.stop(), act.lostDrain]);
      act.guard?.stop(); // then release the lock
      act.guard = null;
      if (REALM.current === act) REALM.current = null;
      log(`activation ${act.id.slice(0, 8)}: stopped`);
    })();
    return act.retiring;
  };
  return act;
}

function start(act, config, log) {
  if (act.retiring) return; // retired before it could start
  if (serveMode(config) === "launchd") {
    act.idleReason = config.serve === "headless"
      ? 'fleets.json "serve": "headless" — the background service (seatlink service install) serves this host'
      : 'fleets.json "serve": "launchd" — the LaunchAgent serves this host';
    log(`${act.idleReason}; this plugin never serves`);
    return;
  }
  if (!serveLockEnabled(config)) {
    // Default (no "serve_lock": true): serve exactly as 0.1.12, with no lock file and no mutex.
    try {
      act.service = createSeatlink({ config, orca: makeOrca(), log, listBots: orcaBots });
    } catch (e) {
      act.idleReason = `start failed (${e.message})`;
      log(`start failed: ${e.message}`);
      return;
    }
    act.idleReason = null;
    act.service.start().catch((e) => log(`start failed: ${e.message}`));
    return;
  }
  const lock = makeServeLock({ role: "orca-plugin", log });
  let startFailed = false;
  act.guard = guardServe({
    lock,
    log,
    onServe: () => {
      try {
        act.service = createSeatlink({ config, orca: makeOrca(), log, listBots: orcaBots, fence: () => lock.verify() });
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

export default async function activate(ctx) {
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

  ctx.events.on("agent.status.changed", (payload) => act.service?.onAgentStatus(payload));
  ctx.commands.register("status", async () => {
    if (!act.service) {
      await ctx.host.call("notifications.show", { title: "Mupot Seatlink", body: `not serving: ${act.idleReason ?? "starting"}` }).catch(() => {});
      return [];
    }
    const rows = act.service.status();
    const body = rows.map((r) => `${r.seat}: ${r.mode} auth=${r.auth_mode} ${r.via}=${r.transport} weld=${r.weld} agent=${r.agent} pending=${r.pending}${r.unread === null ? "" : ` unread=${r.unread}`}`).join("\n");
    await ctx.host.call("notifications.show", { title: "Mupot Seatlink", body: body.slice(0, 1000) || "no seats" }).catch(() => {});
    return rows;
  });

  let config = null;
  try {
    config = loadConfig();
  } catch (e) {
    // Still retire the earlier activation below: this one is now current, so leaving the old one
    // serving would orphan it (no later activation or deactivate() would ever stop it).
    act.idleReason = `config unreadable (${e.message})`;
    log(`start failed: ${e.message}`);
  }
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
      if (config) start(act, config, log);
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
