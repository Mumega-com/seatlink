// The headless idle probe, lifted out of run-headless.mjs so it can be tested.
//
// Run under plain `orca serve` there is no plugin host, so no `agent.status.changed` events ever
// arrive. While a seat has mail pending we probe its terminal and synthesise `done` once it idles.
// Nothing is polled when nothing is pending.
//
// Two things this must not do:
//   - give up on a proven-stale handle. After an Orca restart the registered tab/leaf still names
//     the pane but the cached handle is dead; re-resolve it and retry once. Timeouts are not
//     proof of staleness — they leave mail pending without a false "stale handle" label.
//     Pending mail is never cleared here, so a failed probe only delays the notice.
//   - report `done` for a turn that started while the probe was measuring. The probe is not in the
//     seat's delivery chain, so a hint can deliver between `isIdle` and the synthesised `done`,
//     which would then clear `inflight` and let the next hint inject without an idle check.

import {
  classifyIdleProbeFailure,
  formatProbeFailureLog,
  mayRebindProbeClass,
  proveHandleState,
} from "./probe-classify.mjs";

export {
  classifyIdleProbeError,
  classifyIdleProbeFailure,
  formatProbeFailureLog,
  hasStablePaneId,
  isLostExecDeadlineProvenance,
  isValidTerminalRecord,
  mayRebindProbeClass,
  proveHandleState,
  stripEchoedTimeoutFlags,
} from "./probe-classify.mjs";

/** Rebind only for missing/proven-stale — never timeout, permission, or incomplete/malformed inventory. */
async function recoverHandle({ kind, reason, seat, registry, orca, target, log, detail }) {
  let recovery = kind;
  if (kind === "unknown") {
    recovery = await proveHandleState(orca, target);
  }
  if (!mayRebindProbeClass(recovery)) {
    const logKind = recovery === "alive" ? "unknown" : recovery;
    // Preserve timeout_unproven on the unknown path when inventory proof did not take over.
    const logReason = recovery === "unknown" || recovery === "alive" ? reason : undefined;
    log(formatProbeFailureLog(seat, logKind, detail, logReason));
    return null;
  }
  const rebound = await registry.rebind(seat).catch(() => null);
  if (!rebound) {
    log(`${seat}: idle probe failed (${detail}); no registered pane to rebind`);
    return null;
  }
  log(`${formatProbeFailureLog(seat, recovery, detail)}; rebound and retrying`);
  return rebound;
}

// The seat's harness decides which idle check applies (see orca.isIdle's cursor-only fallback).
const harnessOf = (seat, target) => seat?.spec?.harness ?? target?.harness ?? null;

// Optional `status` = { reporter, intervalMs, now }: slice 2. A seat with status_report on gets its
// terminal state recorded locally (lib/status.mjs; never sent to mupot) from the probe it already takes. Seats with nothing pending are
// probed only when intervalMs (>= 5 min, see lib/status.mjs) is configured and due.
export async function probeSeats({ service, registry, orca, log = () => {}, status = null }) {
  const clock = status?.now ?? Date.now;
  for (const row of service.status()) {
    const seat = service.seats?.get(row.seat);
    const reporting = Boolean(status && seat?.opts?.statusReport);
    const pendingProbe = row.pending && row.mode === "live";
    const statusDue =
      reporting && status.intervalMs > 0 && clock() - (status.reporter.last.get(row.seat)?.at ?? 0) >= status.intervalMs;
    if (!pendingProbe && !statusDue) continue;
    if (!pendingProbe) {
      await reportTerminalState({ seat, row, registry, orca, status, log });
      continue;
    }
    const before = row.deliveries;
    let target = registry.lookup(row.seat);
    if (!target) continue;
    // Pane already known gone: do not probe or send to the dead handle every tick. The seat
    // re-finds on its own cooldown (and delivers if it succeeds).
    if (seat?.paneLost) {
      await seat.kick("probe");
      continue;
    }

    let idle;
    try {
      idle = await orca.isIdle(target.handle, undefined, { harness: harnessOf(seat, target) });
    } catch (e) {
      const failure = classifyIdleProbeFailure(e);
      const rebound = await recoverHandle({
        kind: failure.kind,
        reason: failure.reason,
        seat: row.seat,
        registry,
        orca,
        target,
        log,
        detail: e.message,
      });
      if (!rebound) {
        // Pane not recoverable by tab/leaf: let the seat re-find it by harness+worktree (rate-limited).
        await seat?.reconcilePane?.(e);
        continue;
      }
      try {
        idle = await orca.isIdle(rebound.handle, undefined, { harness: harnessOf(seat, rebound) });
      } catch (e2) {
        log(`${row.seat}: idle probe failed after rebind (${e2.message})`);
        continue;
      }
      target = rebound;
    }
    if (reporting) {
      await status.reporter
        .report({ seat: row.seat, state: idle ? "idle" : "working", refreshMs: status.intervalMs })
        .catch((e) => log(`${row.seat}: status report error (${e.message})`));
    }
    // Busy deferral is intentional: leave mail pending; do not synthesise done or rebind.
    if (!idle) continue;

    // Anything the seat delivered while we were measuring makes this observation stale: the
    // terminal was idle before that turn, not after it.
    const now = service.status().find((r) => r.seat === row.seat);
    if (!now || now.deliveries !== before) {
      log(`${row.seat}: discarding idle observation that overlapped a delivery`);
      continue;
    }
    service.onAgentStatus({
      paneKey: `${target.tabId}:${target.leafId}`,
      worktreeId: target.worktreeId,
      state: "done",
    });
  }
}

// Probe one seat only to report its terminal state (nothing pending). Exited means the pane is
// provably gone or disconnected: a failed probe alone is "unknown", and unknown is never reported.
async function reportTerminalState({ seat, row, registry, orca, status, log }) {
  const target = registry.lookup(row.seat);
  if (!target) return;
  let state = null;
  try {
    state = (await orca.isIdle(target.handle, undefined, { harness: harnessOf(seat, target) })) ? "idle" : "working";
  } catch {
    try {
      const pane = (await orca.listTerminals(target.worktreeId)).find((t) => t.tabId === target.tabId && t.leafId === target.leafId);
      // An empty or partial list proves nothing (Orca restarting, wrong worktree): exited needs the
      // pane itself, found by its stable ids, reporting disconnected.
      if (!pane) {
        log(`${row.seat}: pane not in the terminal list; state unknown, not recording`);
        return;
      }
      state = pane.connected === false ? "exited" : (await orca.isIdle(pane.handle, undefined, { harness: harnessOf(seat, target) })) ? "idle" : "working";
    } catch (e) {
      log(`${row.seat}: terminal state unknown (${e.message}); not reporting`);
      return;
    }
  }
  await status.reporter
    .report({ seat: row.seat, state, refreshMs: status.intervalMs })
    .catch((e) => log(`${row.seat}: status report error (${e.message})`));
}
