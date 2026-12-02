// Slice 2: record a seat's TERMINAL state locally. It is NOT written to mupot.
//
// Why not presence_heartbeat: mupot's heartbeat marks the module `online` whatever `state` it
// carries (state is only an activity label next to it), so an idle or exited seat would read live
// and routines would dispatch to it. There is no honest way to say "exited" through presence, and
// this repo adds no server code. Until mupot has a status surface that cannot imply availability,
// the state lives in a local file that a human, a script or a future mupot adapter can read:
//
//   <STATE_DIR>/terminal-state.json   { "<seat>": { state: working|idle|exited, at: ISO, note } }
//
// It says what the terminal is doing, never task progress. No network, no token, so observe and
// unwelded seats cannot leak or bypass a fence through it.

import path from "node:path";
import { readJson, writeJson, STATE_DIR } from "./state.mjs";

export const TERMINAL_STATES = Object.freeze(["working", "idle", "exited"]);
export const MIN_STATUS_INTERVAL_MS = 5 * 60 * 1000;
export const STATE_FILE = path.join(STATE_DIR, "terminal-state.json");
const NOTE = "orca terminal state only; not task progress and not availability";

export function clampStatusInterval(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return 0; // off: record only from probes that already run
  return Math.max(n, MIN_STATUS_INTERVAL_MS);
}

export function makeStatusReporter({ file = STATE_FILE, now = () => Date.now(), log = () => {} } = {}) {
  const last = new Map(); // seat -> { state, at }
  return {
    last,
    async report({ seat, state, refreshMs = 0 }) {
      if (!TERMINAL_STATES.includes(state)) return { ok: false, reason: "bad_state" };
      const prev = last.get(seat);
      if (prev && prev.state === state && !(refreshMs && now() - prev.at >= refreshMs)) return { ok: true, skipped: true };
      try {
        const all = readJson(file, {});
        all[seat] = { state, at: new Date(now()).toISOString(), note: NOTE };
        writeJson(file, all);
      } catch (e) {
        log(`${seat}: could not record terminal state (${e.code || "error"})`);
        return { ok: false, reason: "write_failed" };
      }
      last.set(seat, { state, at: now() });
      return { ok: true };
    },
  };
}
