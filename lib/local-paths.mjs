// Two machine-local files seatlink may use, each a top-level config key (0.2.0):
//
//   "herdr_seats_file"        the Herdr seatlink roster. While Herdr's seatlink runs, the agents it
//                             lists are forced to observe here (one waker per agent).
//   "operator_notify_script"  the script that pushes ALERT lines to a human when
//                             MUPOT_SEATLINK_ALERT_NOTIFY=1. It must print exactly
//                             "<its file name without .sh>: delivered, message_id <n>".
//
// The notify script comes only from the config key, else the neutral default: seatlink never
// guesses which script to run. A machine that pushed alerts before 0.2.0 sets the key once;
// until then its alerts are logged only (wake is unaffected), and the log says which key to set.
//
// The Herdr roster: the config key → the neutral default, if that file exists → an older roster
// found by its folder shape under ~/dev/agents (exactly one match, else none and fail closed),
// with ONE deprecation line naming the key → the neutral default. The headless runner never takes
// that fallback.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const HERDR_SEATS_KEY = "herdr_seats_file";
export const NOTIFY_SCRIPT_KEY = "operator_notify_script";
export const neutralHerdrSeats = (home = os.homedir()) => path.join(home, ".local/share/mupot-seatlink/bridge/seats.json");
export const neutralNotifyScript = (home = os.homedir()) => path.join(home, "scripts/seatlink-notify.sh");
const LEGACY_HERDR_TAIL = ["designs", "herdr-event-bus", "plugin", "mupot-seatlink", "bridge", "seats.json"];
const isFile = (fsImpl, p) => {
  try {
    return fsImpl.statSync(p).isFile();
  } catch {
    return false;
  }
};

// A key's value: an absolute path, or one starting with "~/". Anything else → { error }.
function keyPath(config, key, home) {
  const v = config?.[key];
  if (v === undefined || v === null) return null;
  if (typeof v !== "string" || !v || /[\0\n\r]/.test(v)) return { error: `config "${key}" must be a file path` };
  const p = v.startsWith("~/") ? path.join(home, v.slice(2)) : v;
  if (!path.isAbsolute(p)) return { error: `config "${key}" must be an absolute path or start with ~/` };
  return { path: p };
}

const deprecated = (log, key, p) => log(`deprecated: using ${p} because "${key}" is not set; set "${key}" in your config to keep using it`);

// Returns a path, or null (= "no roster": with Herdr running every seat is forced to observe).
export function resolveHerdrSeatsFile({ config = {}, home = os.homedir(), log = () => {}, legacy = true, fsImpl = fs } = {}) {
  const k = keyPath(config, HERDR_SEATS_KEY, home);
  if (k?.error) {
    log(`${k.error} — no Herdr roster is read (with Herdr running, every seat stays in observe)`);
    return null;
  }
  if (k) return k.path;
  const neutral = neutralHerdrSeats(home);
  if (!legacy || isFile(fsImpl, neutral)) return neutral;
  let found = [];
  try {
    const base = path.join(home, "dev", "agents");
    found = fsImpl.readdirSync(base).map((d) => path.join(base, d, ...LEGACY_HERDR_TAIL)).filter((p) => isFile(fsImpl, p));
  } catch {
    found = [];
  }
  if (found.length === 1) {
    deprecated(log, HERDR_SEATS_KEY, found[0]);
    return found[0];
  }
  if (found.length > 1) {
    log(`several old Herdr rosters found; set "${HERDR_SEATS_KEY}" to the right one — none is read (with Herdr running, every seat stays in observe)`);
    return null;
  }
  return neutral;
}

// Returns the notify script's path (it may not exist; then nothing is run), or null for a bad key.
export function resolveNotifyScript({ config = {}, home = os.homedir(), log = () => {} } = {}) {
  const k = keyPath(config, NOTIFY_SCRIPT_KEY, home);
  if (k?.error) {
    log(`${k.error} — alerts are logged only`);
    return null;
  }
  return k ? k.path : neutralNotifyScript(home);
}

// A script seatlink may run: a regular file (after following a symlink) owned by this user, never
// world-writable, and group-writable only when the group is this user's own primary group (the
// usual per-user group). Returns null when fine, else a plain reason.
export function notifyScriptProblem(script, { fsImpl = fs, uid = process.getuid?.(), gid = process.getgid?.() } = {}) {
  let st;
  try {
    st = fsImpl.statSync(script);
  } catch (e) {
    return e.code === "ENOENT" ? "missing" : "unreadable";
  }
  if (!st.isFile()) return "not a regular file";
  if (uid !== undefined && st.uid !== uid) return "owned by another user";
  if ((st.mode & 0o002) !== 0) return "writable by others";
  if ((st.mode & 0o020) !== 0 && (gid === undefined || st.gid !== gid)) return "writable by its group";
  return null;
}

// The delivery receipt a notify script prints: "<name without .sh>: delivered, message_id <n>".
export function deliveredMarker(script) {
  const name = path.basename(String(script ?? "")).replace(/\.sh$/, "");
  const esc = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^${esc}: delivered, message_id ([1-9]\\d*)\\s*$`);
}
