// A small local snapshot of what the background service is doing, for `seatlink doctor`:
//
//   <state dir>/service-status.json
//     { version, role, pid, started_at, at, seats: [{ seat, fleet, agent_id, mode, via, transport,
//       weld, pending, delivery_kind, bot }], problem?, usage? }
//
// Written by run-headless.mjs at start and then at most once a minute (or sooner when a seat's
// state changes), only while it serves. It holds no secret: no token, key, ticket, URL or mail
// body, only the same words `Mupot Seatlink: status` already shows. It is never sent anywhere.

import fs from "node:fs";
import path from "node:path";
import { STATE_DIR, readJson, writeJson } from "./state.mjs";

export const HEALTH_FILE = path.join(STATE_DIR, "service-status.json");
export const HEALTH_MIN_GAP_MS = 60_000;
// Older than this, the snapshot no longer says anything about the service.
export const HEALTH_STALE_MS = 3 * 60_000;

const SEAT_FIELDS = ["seat", "fleet", "mode", "via", "transport", "weld", "pending", "delivery_kind", "bot"];

export function snapshotSeats(rows, agentOf = () => null) {
  return rows.map((r) => ({ ...Object.fromEntries(SEAT_FIELDS.filter((k) => r[k] !== undefined).map((k) => [k, r[k]])), agent_id: agentOf(r.seat) }));
}

export function makeHealthWriter({ service, version, role = "headless", file = HEALTH_FILE, now = () => Date.now(), pid = process.pid, write = writeJson, minGapMs = HEALTH_MIN_GAP_MS, problem = () => null, usage = () => null }) {
  const startedAt = new Date(now()).toISOString();
  let lastKey = null;
  let lastAt = 0;
  return {
    tick() {
      const seats = snapshotSeats(service.status(), (name) => service.seats.get(name)?.agent ?? null);
      const wrong = problem();
      const reports = usage(); // { state, reason?, sent_at } while usage reports are on
      const key = JSON.stringify([seats, wrong, reports]);
      const t = now();
      if (key === lastKey && t - lastAt < minGapMs) return false;
      write(file, { version, role, pid, started_at: startedAt, at: new Date(t).toISOString(), seats, ...(wrong ? { problem: wrong } : {}), ...(reports ? { usage: reports } : {}) });
      lastKey = key;
      lastAt = t;
      return true;
    },
  };
}

// { snapshot, fresh, ageMs } or null when there is none.
export function readHealth({ file = HEALTH_FILE, now = () => Date.now(), read = readJson } = {}) {
  const snapshot = read(file, null);
  if (!snapshot || typeof snapshot !== "object" || !Array.isArray(snapshot.seats)) return null;
  const ageMs = now() - Date.parse(snapshot.at);
  return { snapshot, ageMs, fresh: Number.isFinite(ageMs) && ageMs >= -60_000 && ageMs < HEALTH_STALE_MS };
}

// The last `hinted` and `notified` receipt per agent, from the tail of receipts.jsonl (at most
// `maxBytes` read, so a long-running host's big file stays cheap).
export function lastReceipts(file, { maxBytes = 2 * 1024 * 1024, fsImpl = fs } = {}) {
  const out = new Map();
  let text = "";
  try {
    const st = fsImpl.statSync(file);
    const fd = fsImpl.openSync(file, "r");
    try {
      const len = Math.min(st.size, maxBytes);
      const buf = Buffer.alloc(len);
      fsImpl.readSync(fd, buf, 0, len, st.size - len);
      text = buf.toString("utf8");
    } finally {
      fsImpl.closeSync(fd);
    }
  } catch {
    return out;
  }
  for (const line of text.split("\n")) {
    if (!line.startsWith("{")) continue;
    let r;
    try {
      r = JSON.parse(line);
    } catch {
      continue;
    }
    const agent = r.agent ?? r.mupot_agent_id ?? r.agent_id;
    if (typeof agent !== "string" || (r.kind !== "hinted" && r.kind !== "notified")) continue;
    const e = out.get(agent) ?? {};
    e[r.kind] = r;
    out.set(agent, e);
  }
  return out;
}
