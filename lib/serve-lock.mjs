// One host has exactly ONE serving seatlink, chosen by static config (fleets.json top-level
// "serve"): with "serve": "launchd" the Orca plugin never serves and run-headless.mjs (the macOS
// LaunchAgent) is the only server; without it the plugin serves as before. The Orca plugin and
// the headless runner share seats, cursors and receipts in the state dir, so this lock is a
// STARTUP GUARD against running two servers by mistake. It is not a lease and nothing hands the
// host over between running servers:
//
//   <state dir>/serve.lock   { token, pid, role, at, bootId, startTime }   mode 0600, O_EXCL
//
// - A lock is LIVE while its process is: same boot (bootId), pid alive, and that pid's start time
//   equal to the one recorded. A lock from an earlier boot, a gone pid, or a pid now belonging to
//   another process (start time differs: reuse after a crash or reboot) is DEAD. A live pid whose
//   start time is missing, unreadable or recorded in another format counts as LIVE (refuse rather
//   than guess). A lock held by another activation in this same process that has not released is live.
// - OPT-IN: all of this runs only with fleets.json "serve_lock": true (serveLockEnabled).
// - A server refuses to start while the lock is live. A dead lock is replaced at startup only,
//   and only inside the recovery mutex: <lock>.recover.<n>/, built as a temp dir that already
//   holds the owner record {pid, bootId, startTime} and renamed into place (atomic; fails if the
//   generation exists), so no generation is ever without a record. The starter re-reads the lock there and replaces it only if
//   it is still the same dead lock it observed, re-checking inode and token immediately before
//   the unlink. A generation whose owner record names a provably dead owner (same rules as the
//   lock) is skipped by moving to n+1, never deleted, so a SIGKILL inside the mutex cannot wedge
//   later starts. A generation that vanished is free and retried; one with a live owner or no
//   record yet refuses (the runner exits 75 and retries next start).
//   Nothing renames or deletes a lock it did not re-verify under the mutex; no tombstones.
// - While serving, the holder re-checks every 15 s (and before every seat send and flight call;
//   headless mail-bridge/spool passes only at pass entry) that the lock still
//   carries its token. Missing, foreign or unreadable (EIO...) fails closed: it stops serving and
//   does not try to win the lock back.
// - Release removes the lock only while it carries our token.
// Run exactly one server per host; the guard only catches mistakes.

import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { STATE_DIR, ensureStateDir } from "./state.mjs";

export const SERVE_LOCK_FILE = path.join(STATE_DIR, "serve.lock");
export const LOCK_CHECK_MS = 15_000;
export const ACQUIRE_RETRY_MAX_MS = 300_000;
// An unparseable lock (a starter crashed mid-write) younger than this is treated as being written.
const UNREADABLE_GRACE_MS = 60_000;

// Tokens of locks held, and not yet released, by any activation in this JS realm. Kept on
// globalThis so a re-imported plugin module still sees the earlier activation's live lock.
const LIVE = (globalThis[Symbol.for("mupot-seatlink.liveServeLocks")] ??= new Set());

export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM"; // exists, owned by someone else
  }
}

// This boot's id. Linux: /proc/sys/kernel/random/boot_id. macOS: kern.bootsessionuuid, else
// kern.boottime seconds. null when unknown (then boots are not compared).
let bootIdCache;
export function currentBootId() {
  if (bootIdCache !== undefined) return bootIdCache;
  bootIdCache = null;
  try {
    if (process.platform === "linux") bootIdCache = fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim() || null;
    else if (process.platform === "darwin") {
      try {
        bootIdCache = execFileSync("/usr/sbin/sysctl", ["-n", "kern.bootsessionuuid"], { encoding: "utf8" }).trim() || null;
      } catch {
        const m = /sec = (\d+)/.exec(execFileSync("/usr/sbin/sysctl", ["-n", "kern.boottime"], { encoding: "utf8" }));
        bootIdCache = m ? `boottime:${m[1]}` : null;
      }
    }
  } catch {
    bootIdCache = null;
  }
  return bootIdCache;
}

// A process's start time as an opaque "<scheme>:<value>" string, or null when it cannot be read.
// Linux: /proc/<pid>/stat field 22 ("ticks:", time-zone free). Elsewhere (macOS): `ps -o lstart=`
// run with TZ=UTC and LC_ALL=C ("utc:"), so holders and starters in different time zones, or a
// laptop that changed zone, read the same value.
export function processStartTime(pid, { platform = process.platform, run = execFileSync, readFile = fs.readFileSync } = {}) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    if (platform === "linux") {
      const stat = readFile(`/proc/${pid}/stat`, "utf8");
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      return fields[19] ? `ticks:${fields[19]}` : null; // field 22 overall; fields[0] is field 3
    }
    const out = String(run("/bin/ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", env: { ...process.env, LC_ALL: "C", TZ: "UTC" }, stdio: ["ignore", "pipe", "ignore"] })).trim();
    return out ? `utc:${out.replace(/\s+/g, " ")}` : null;
  } catch {
    return null;
  }
}
const bootScheme = (id) => (typeof id === "string" && id.startsWith("boottime:") ? "boottime" : "uuid");
const scheme = (t) => (typeof t === "string" && t.includes(":") ? t.slice(0, t.indexOf(":")) : null);
export const RECOVERY_GENERATIONS = 64;

// The startup guard is OPT-IN: only top-level fleets.json "serve_lock": true turns it on. Without
// it the plugin and the runner behave as 0.1.12 (no lock file, no mutex, no exit 75), so the lock
// can never deafen a host that did not ask for it.
export function serveLockEnabled(config) {
  return config?.serve_lock === true;
}

// Which server this host runs, from fleets.json. "launchd" = the LaunchAgent only. "headless"
// (0.2.0, written by `seatlink init`) means the same on any OS: the background service started by
// `seatlink service install` (a LaunchAgent on macOS, a systemd user unit on Linux) is the only
// server, and the Orca plugin never serves.
export function serveMode(config) {
  return config?.serve === "launchd" || config?.serve === "headless" ? "launchd" : "plugin";
}

// Read-only check of whether a live server currently holds `serve.lock`, without creating,
// touching, or taking over the file. Fails closed on I/O error (`held: true, error`).
export function inspectServeLock({
  file = SERVE_LOCK_FILE,
  now = Date.now,
  pid = process.pid,
  isAlive = pidAlive,
  bootId = currentBootId(),
  startTimeOf = processStartTime,
  live = LIVE,
  fsImpl = fs,
} = {}) {
  let st;
  try {
    st = fsImpl.statSync(file);
  } catch (e) {
    if (e.code === "ENOENT") return { held: false, holder: null, deadReason: null };
    return { held: true, holder: null, deadReason: null, error: e.code ?? e.message };
  }
  let body = null;
  try {
    const text = fsImpl.readFileSync(file, "utf8");
    try {
      body = JSON.parse(text);
    } catch {
      body = null;
    }
  } catch (e) {
    if (e.code === "ENOENT") return { held: false, holder: null, deadReason: null };
    return { held: true, holder: null, deadReason: null, error: e.code ?? e.message };
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    const dead = now() - st.mtimeMs >= UNREADABLE_GRACE_MS ? "unreadable lock" : null;
    return { held: !dead, holder: null, deadReason: dead };
  }
  const myStart = startTimeOf(pid);
  const dead = (() => {
    if (body.bootId && bootId && bootScheme(body.bootId) === bootScheme(bootId) && body.bootId !== bootId) return "left by an earlier boot";
    if (body.pid === pid) {
      if (body.startTime && myStart && scheme(body.startTime) === scheme(myStart) && body.startTime !== myStart) return "pid reused (start time differs)";
      if (live.has(body.token)) return null;
      return body.startTime && body.startTime === myStart ? "left by an earlier activation of this process" : null;
    }
    if (!isAlive(body.pid)) return "process gone";
    if (!body.startTime) return null;
    const pst = startTimeOf(body.pid);
    if (pst === null || scheme(pst) !== scheme(body.startTime)) return null;
    return pst === body.startTime ? null : "pid reused (start time differs)";
  })();
  return { held: !dead, holder: body, deadReason: dead };
}

export function makeServeLock({
  file = SERVE_LOCK_FILE,
  role,
  log = () => {},
  now = Date.now,
  pid = process.pid,
  isAlive = pidAlive,
  bootId = currentBootId(),
  startTimeOf = processStartTime,
  live = LIVE,
  fsImpl = fs,
} = {}) {
  const token = crypto.randomUUID();
  const myStart = startTimeOf(pid);
  const mutexName = (n) => `${file}.recover.${n}`;
  let mutexDir = null;
  let held = false;

  // Read errors (ENOENT, EIO, EACCES...) propagate: an unreadable file is not a verdict on the
  // lock, and acquire() turns them into guardServe's backoff. Only content that was read but is not
  // JSON (a starter crashed mid-write) is "malformed" (null), with its own grace period.
  const parse = (f) => {
    const text = fsImpl.readFileSync(f, "utf8");
    try {
      return JSON.parse(text);
    } catch {
      return null;
    }
  };
  const read = () => {
    try {
      const st = fsImpl.statSync(file);
      return { body: parse(file), mtimeMs: st.mtimeMs, ino: st.ino };
    } catch (e) {
      if (e.code === "ENOENT") return null;
      throw e;
    }
  };
  const same = (a, b) => Boolean(a && b) && a.ino === b.ino && (a.body?.token ?? null) === (b.body?.token ?? null);
  const describe = (b) => `${b?.role ?? "unknown"} pid ${b?.pid ?? "?"}`;
  const ensureDir = () => {
    if (file === SERVE_LOCK_FILE) ensureStateDir();
  };
  const create = () => {
    ensureDir();
    const fd = fsImpl.openSync(file, "wx", 0o600);
    try {
      fsImpl.writeSync(fd, JSON.stringify({ token, pid, role, at: new Date(now()).toISOString(), bootId, startTime: myStart }) + "\n");
    } finally {
      fsImpl.closeSync(fd);
    }
  };
  const claimed = () => {
    held = true;
    live.add(token);
    log(`serve lock: acquired as ${role} pid ${pid} — this process serves the host`);
    return { ok: true };
  };
  // Why a recorded identity is provably dead, or null while it is (or may be) alive. `ownPid`
  // decides a record carrying this very pid.
  const identityDead = (b, ownPid) => {
    // Boot ids are compared only in the same format: macOS falls back from kern.bootsessionuuid to
    // "boottime:<sec>" when the UUID lookup fails, and two formats for one boot prove nothing.
    if (b.bootId && bootId && bootScheme(b.bootId) === bootScheme(bootId) && b.bootId !== bootId) return "left by an earlier boot";
    if (b.pid === pid) {
      if (b.startTime && myStart && scheme(b.startTime) === scheme(myStart) && b.startTime !== myStart) return "pid reused (start time differs)";
      return ownPid(b);
    }
    if (!isAlive(b.pid)) return "process gone";
    if (!b.startTime) return null; // live pid, no identity recorded: refuse rather than guess
    const st = startTimeOf(b.pid);
    if (st === null || scheme(st) !== scheme(b.startTime)) return null; // cannot compare: respect it
    return st === b.startTime ? null : "pid reused (start time differs)";
  };
  // Why a lock is dead (may be replaced at startup, under the mutex), or null while it is live.
  const deadReason = (cur) => {
    const b = cur.body;
    if (!b) return now() - cur.mtimeMs >= UNREADABLE_GRACE_MS ? "unreadable lock" : null;
    return identityDead(b, (own) => {
      if (live.has(own.token)) return null; // another activation in this process still holds it
      return own.startTime && own.startTime === myStart ? "left by an earlier activation of this process" : null;
    });
  };
  const readOwner = (dir) => {
    try {
      return JSON.parse(fsImpl.readFileSync(path.join(dir, "owner.json"), "utf8"));
    } catch {
      return null;
    }
  };
  // A recovery generation: "free" (it vanished: retry it), "dead" (an owner record exists and that
  // owner is provably dead: skip it) or "live" (a live owner, or no record yet: refuse).
  const mutexState = (dir) => {
    const owner = readOwner(dir);
    if (!owner) {
      try {
        fsImpl.statSync(dir);
      } catch (e) {
        if (e.code === "ENOENT") return { state: "free" };
      }
      return { state: "live", owner: null }; // record not written yet (or unreadable): never skipped
    }
    const why = identityDead(owner, () => null); // our own pid inside the mutex is a live starter
    return why ? { state: "dead", why, owner } : { state: "live", owner };
  };
  // Recovery mutex: an atomic mkdir of the lowest generation whose earlier generations all have an
  // owner record naming a provably dead owner. Dead generations are skipped, never deleted
  // (deleting one could let two starters in), so a starter killed inside the mutex cannot block
  // later starts. A generation that vanished is free and is retried, never skipped.
  const enterRecovery = () => {
    ensureDir();
    // The generation is built as a temp dir that already holds the owner record, then renamed into
    // place, so a record-less generation can never be created (a crash leaves only the temp dir,
    // which no starter ever reads). rename() onto a generation that exists fails (EEXIST/ENOTEMPTY).
    const tmp = `${file}.recover-tmp.${token}`;
    const build = () => {
      fsImpl.mkdirSync(tmp, { mode: 0o700 });
      fsImpl.writeFileSync(path.join(tmp, "owner.json"), JSON.stringify({ token, pid, role, bootId, startTime: myStart, at: new Date(now()).toISOString() }) + "\n", { mode: 0o600 });
    };
    const discard = () => {
      try {
        fsImpl.rmSync(tmp, { recursive: true, force: true });
      } catch {
        // a leftover temp dir is never read by anyone
      }
    };
    build();
    let retries = 0;
    for (let n = 0; n < RECOVERY_GENERATIONS; n++) {
      const dir = mutexName(n);
      try {
        fsImpl.renameSync(tmp, dir);
      } catch (e) {
        if (e.code !== "EEXIST" && e.code !== "ENOTEMPTY") {
          discard();
          throw e;
        }
        const m = mutexState(dir);
        if (m.state === "free") {
          if (++retries > 8) {
            discard();
            log("serve lock: recovery mutex keeps changing — not serving from here");
            return false;
          }
          n--; // same generation again
          continue;
        }
        if (m.state === "dead") {
          log(`serve lock: skipping stale recovery mutex ${path.basename(dir)} (${m.why}, ${describe(m.owner)})`);
          continue;
        }
        discard();
        log(m.owner
          ? `serve lock: another starter (${describe(m.owner)}) is recovering the lock (${dir}) — not serving from here`
          : `serve lock: recovery mutex ${dir} has no owner record — not serving from here; remove that directory once no seatlink is starting`);
        return false;
      }
      mutexDir = dir;
      return true;
    }
    discard();
    log(`serve lock: ${RECOVERY_GENERATIONS} stale recovery mutexes (${file}.recover.*) — not serving; remove them once no seatlink is starting`);
    return false;
  };
  const leaveRecovery = () => {
    if (!mutexDir) return;
    try {
      fsImpl.rmSync(mutexDir, { recursive: true, force: true });
    } catch (e) {
      log(`serve lock: could not remove recovery mutex ${mutexDir} (${e.code ?? e.message})`);
    }
    mutexDir = null;
  };

  return {
    get held() {
      return held;
    },
    // Startup only. { ok: true } or { ok: false, holder, reason }. Throws only on I/O errors.
    acquire() {
      if (held) return { ok: true };
      try {
        create();
        return claimed();
      } catch (e) {
        if (e.code !== "EEXIST") throw e;
      }
      const seen = read();
      if (!seen) {
        // Released between our create and read: claim the empty path once more (O_EXCL).
        try {
          create();
          return claimed();
        } catch (e) {
          if (e.code !== "EEXIST") throw e;
          return { ok: false, holder: read()?.body ?? null, reason: "another server started at the same time" };
        }
      }
      const why = deadReason(seen);
      if (!why) return { ok: false, holder: seen.body };
      if (!enterRecovery()) return { ok: false, holder: seen.body, reason: "recovery in progress or blocked" };
      try {
        // Re-verify inside the mutex: replace only the very lock observed dead, if it is still dead.
        const cur = read();
        if (!cur) {
          try {
            create();
            return claimed();
          } catch (e) {
            if (e.code !== "EEXIST") throw e;
            return { ok: false, holder: read()?.body ?? null };
          }
        }
        if (!same(cur, seen) || !deadReason(cur)) return { ok: false, holder: cur.body, reason: "lock replaced while starting" };
        // Never unlink by path alone: re-check inode and token immediately before the unlink.
        const last = read();
        if (!same(last, seen)) return { ok: false, holder: last?.body ?? null, reason: "lock replaced while starting" };
        fsImpl.unlinkSync(file);
        log(`serve lock: replaced a dead lock from ${describe(seen.body)} (${why})`);
        try {
          create();
        } catch (e) {
          if (e.code !== "EEXIST") throw e;
          return { ok: false, holder: read()?.body ?? null };
        }
        return claimed();
      } finally {
        leaveRecovery();
      }
    },
    // true only while the lock carries our token. Fails closed on any error.
    verify() {
      if (!held) return false;
      try {
        return read()?.body?.token === token;
      } catch {
        return false;
      }
    },
    release() {
      if (!held) return;
      held = false;
      live.delete(token);
      try {
        // A live lock is only ever removed by its holder; recovery touches dead locks only.
        if (read()?.body?.token === token) fsImpl.unlinkSync(file);
      } catch {
        // unreadable: leave it; it is dead once we are, and the next start replaces it
      }
    },
    holder() {
      try {
        return read()?.body ?? null;
      } catch {
        return null;
      }
    },
  };
}

// Start serving once, at startup, if the lock allows it. Returns { serving, holder, stop() }.
// - Lock held by a live pid: refused. Nothing is polled; this process never serves.
// - Acquire failed with an I/O error (EACCES, EIO...): retried with backoff (2x everyMs doubling,
//   capped), never thrown. This is not a takeover: the lock was never ours or anyone's.
// - Serving: every everyMs the lock is verified; if that fails (gone, foreign, unreadable) onLost()
//   runs once and nothing is retried.
export function guardServe({ lock, log = () => {}, onServe, onLost, onRefused = () => {}, everyMs = LOCK_CHECK_MS, setTimeoutImpl = setTimeout, clearTimeoutImpl = clearTimeout, setIntervalImpl = setInterval, clearIntervalImpl = clearInterval }) {
  let checker = null;
  let retry = null;
  let errors = 0;
  let stopped = false;
  const state = { serving: false, holder: null };
  const attempt = () => {
    retry = null;
    if (stopped) return;
    let r;
    try {
      r = lock.acquire();
    } catch (e) {
      errors++;
      const wait = Math.min(ACQUIRE_RETRY_MAX_MS, everyMs * 2 ** errors);
      log(`serve lock: acquire failed (${e.code ?? e.message}); not serving, retry in ${Math.round(wait / 1000)}s`);
      retry = setTimeoutImpl(attempt, wait);
      return;
    }
    if (!r.ok) {
      state.holder = r.holder ?? null;
      log(`serve lock held by ${r.holder?.role ?? "another seatlink"} pid ${r.holder?.pid ?? "?"}${r.reason ? ` (${r.reason})` : ""} — not serving from here (run exactly one server per host)`);
      onRefused(state.holder);
      return;
    }
    state.serving = true;
    onServe();
    checker = setIntervalImpl(() => {
      if (lock.verify()) return;
      clearIntervalImpl(checker);
      checker = null;
      state.serving = false;
      log("serve lock: no longer verified (removed, replaced or unreadable) — stopping, not retrying");
      try {
        onLost();
      } catch (e) {
        log(`serve lock: stop failed: ${e.message}`);
      }
    }, everyMs);
  };
  attempt();
  return {
    get serving() {
      return state.serving;
    },
    get holder() {
      return state.holder;
    },
    stop() {
      stopped = true;
      if (checker) clearIntervalImpl(checker);
      if (retry) clearTimeoutImpl(retry);
      checker = retry = null;
      lock.release();
    },
  };
}
