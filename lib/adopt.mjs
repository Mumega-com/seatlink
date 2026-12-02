// Adopt an EXISTING Orca terminal as a seat (bin/fleet adopt). `bin/fleet up` only registers
// terminals it creates; this binds one that is already running, for example the Claude pane a
// supervised canary runs in.
//
// Attribution is still Orca's, never the terminal's: the entry is built from `orca terminal show`
// (worktreeId, tabId, leafId), which the agent inside the pane cannot rewrite. Titles are ignored.
//
// Refusals (each is a way two seats, or two terminals, could end up claiming one inbox):
//   - the seat is not in the fleet, or the fleet belongs to another host;
//   - the terminal does not exist, or Orca did not return its tab/leaf/worktree;
//   - the terminal is already registered to a DIFFERENT seat (one pane = one seat);
//   - the seat is already bound to a different terminal that is still alive, unless `force`.
// A binding to a terminal that no longer exists is replaced without `force`: it is stale, and
// replacing it cannot create a second live consumer.

import { paneKeyOf } from "./registry.mjs";

export async function adoptTerminal({ registry, orca, fleet, seat, handle, host, force = false, now = () => new Date().toISOString() }) {
  const spec = (fleet.seats || []).find((s) => s.seat === seat);
  if (!spec) return { ok: false, reason: "unknown_seat" };
  if (fleet.host && host && fleet.host !== host) return { ok: false, reason: "wrong_host" };
  if (!handle) return { ok: false, reason: "terminal_required" };

  let t;
  try {
    t = await orca.showTerminal(handle);
  } catch {
    return { ok: false, reason: "terminal_not_found" };
  }
  if (!t?.worktreeId || !t?.tabId || !t?.leafId) return { ok: false, reason: "terminal_unresolved" };

  const pane = paneKeyOf(t);
  for (const [other, e] of Object.entries(registry.all())) {
    if (other !== seat && paneKeyOf(e) === pane && e.worktreeId === t.worktreeId) {
      return { ok: false, reason: "terminal_bound_to_other_seat", other };
    }
  }

  const current = registry.lookup(seat);
  if (current && !(paneKeyOf(current) === pane && current.worktreeId === t.worktreeId)) {
    const alive = (await orca.listTerminals(current.worktreeId).catch(() => [])).some(
      (x) => x.tabId === current.tabId && x.leafId === current.leafId,
    );
    if (alive && !force) return { ok: false, reason: "seat_bound_to_live_terminal", current: current.handle };
  }

  const entry = {
    fleet: fleet.name,
    worktreeId: t.worktreeId,
    handle: t.handle || handle,
    tabId: t.tabId,
    leafId: t.leafId,
    harness: spec.harness ?? null,
    adoptedAt: now(),
  };
  registry.set(seat, entry);
  return { ok: true, entry, replaced: current?.handle ?? null };
}
