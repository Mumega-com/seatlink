// seat <-> Orca pane binding. This is the attribution source: a seat is whatever pane the
// launcher (`bin/fleet up`) created for it, identified by Orca's own tabId/leafId. Terminal
// titles are NOT used — agents rewrite their titles (OSC), so a title is self-declaration.
//
// registry.json: { "version": 1, "seats": { "<seat>": { fleet, worktreeId, handle, tabId, leafId,
//                                                        harness, launchedAt } } }
// The launcher creates entries. The plugin refreshes `handle` for an existing pane after an Orca
// restart (handles are runtime-scoped; tabId/leafId are not). `refind` only OBSERVES: it never
// adopts a different pane and never rewrites tab/leaf. The operator repoints a seat via registry.json
// or the launcher.

import fs from "node:fs";
import { REGISTRY_FILE, readJson, writeJson } from "./state.mjs";

export const paneKeyOf = (e) => `${e.tabId}:${e.leafId}`;

export function makeRegistry({ orca, file = REGISTRY_FILE }) {
  let mtime = -1;
  let data = { version: 1, seats: {} };
  let byPane = new Map();

  const reload = () => {
    let m = 0;
    try {
      m = fs.statSync(file).mtimeMs;
    } catch {
      m = 0;
    }
    if (m === mtime) return;
    mtime = m;
    data = readJson(file, { version: 1, seats: {} });
    data.seats ||= {};
    byPane = new Map(Object.entries(data.seats).map(([seat, e]) => [paneKeyOf(e), { seat, ...e }]));
  };

  return {
    // Resolve an Orca status event to a seat. The event's worktreeId must match the registered
    // one too, so a pane key reused in another workspace can never impersonate a seat.
    seatForPane(paneKey, worktreeId) {
      reload();
      const hit = byPane.get(paneKey);
      if (!hit) return null;
      if (worktreeId && hit.worktreeId !== worktreeId) return null;
      return hit.seat;
    },
    lookup(seat) {
      reload();
      return data.seats[seat] || null;
    },
    all() {
      reload();
      return data.seats;
    },
    set(seat, entry) {
      reload();
      data.seats[seat] = entry;
      writeJson(file, data);
      mtime = -1;
    },
    // Observe the registered pane. NEVER adopts a sibling and never changes tab/leaf: delivering to
    // the WRONG pane is worse than not delivering, so the operator repoints the seat.
    //   { status: "live", entry }       registered pane exists and is writable (handle refreshed)
    //   { status: "gone", reason }      clean inventory, registered pane absent
    //   { status: "unusable", reason }  registered pane present but disconnected/not writable
    //   { status: "unknown", reason }   inventory empty, unreadable or partially malformed: proves nothing
    async refind(seat) {
      reload();
      const e = data.seats[seat];
      if (!e) return { status: "unknown", reason: "unregistered" };
      const listed = await orca.listTerminals();
      // An empty or non-array list is "Orca restarting / wrong scope", never proof the pane is gone.
      if (!Array.isArray(listed) || listed.length === 0) return { status: "unknown", reason: "empty_inventory" };
      const terms = listed.filter((t) => t && typeof t.handle === "string" && t.handle && t.tabId && t.leafId);
      // Any malformed record means the inventory is partial: absence proves nothing, and a present
      // pane is still only trusted from a clean listing.
      if (terms.length !== listed.length) return { status: "unknown", reason: "malformed_inventory" };
      const here = terms.find((t) => t.tabId === e.tabId && t.leafId === e.leafId);
      if (!here) return { status: "gone", reason: "registered_pane_absent" };
      if (here.writable === false || here.connected === false) return { status: "unusable", reason: "registered_pane_not_connected" };
      if (here.handle !== e.handle) {
        data.seats[seat] = { ...e, handle: here.handle }; // handle refresh only; tab/leaf unchanged
        writeJson(file, data);
        mtime = -1;
      }
      return { status: "live", entry: data.seats[seat] };
    },
    async rebind(seat) {
      reload();
      const e = data.seats[seat];
      if (!e) return null;
      const t = (await orca.listTerminals(e.worktreeId)).find((x) => x.tabId === e.tabId && x.leafId === e.leafId);
      if (!t) return null;
      if (t.handle !== e.handle) {
        data.seats[seat] = { ...e, handle: t.handle };
        writeJson(file, data);
        mtime = -1;
      }
      return data.seats[seat];
    },
  };
}
