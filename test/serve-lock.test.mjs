import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { makeServeLock, guardServe, serveMode, LOCK_CHECK_MS, currentBootId, processStartTime, pidAlive } from "../lib/serve-lock.mjs";

// One server per host by static config; the lock is a startup guard only (#35 scope cut).
// Liveness = same boot + pid alive + same pid start time. Dead locks are replaced only inside an
// mkdir recovery mutex, after re-reading the lock there.

const tmpLock = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), "seatlink-guard-")), "serve.lock");
const writeLock = (file, body) => fs.writeFileSync(file, JSON.stringify(body) + "\n", { mode: 0o600 });
const LIB = new URL("../lib/serve-lock.mjs", import.meta.url).href;
const HEADLESS = new URL("../run-headless.mjs", import.meta.url).pathname;
// Fake identities for in-process tests: boot "B", pid N started at "T<N>".
const fake = (pid, extra = {}) => ({ pid, bootId: "B", startTimeOf: (p) => `T${p}`, isAlive: () => true, live: new Set(), ...extra });
const deadBody = (extra = {}) => ({ token: "dead", pid: 999_999, role: "orca-plugin", bootId: "B", startTime: "T999999", ...extra });

function sleeper() {
  const p = spawn("/bin/sleep", ["30"], { stdio: "ignore" });
  return p;
}
async function waitFor(fn, ms = 5_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fn()) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return false;
}

// A real process that takes the lock and holds it, appending "holder seq1" to a log while verified.
function holderProcess(file, { handoffLog = null, hold = 60_000 } = {}) {
  const src = `import fs from "node:fs";
    import { makeServeLock } from ${JSON.stringify(LIB)};
    const l = makeServeLock({ file: ${JSON.stringify(file)}, role: "holder" });
    const r = l.acquire();
    process.stdout.write(r.ok ? "ready\\n" : "refused\\n");
    const log = ${JSON.stringify(handoffLog)};
    if (r.ok && log) setInterval(() => { if (l.verify()) fs.appendFileSync(log, "holder seq1\\n"); }, 20);
    setTimeout(() => process.exit(0), ${hold});`;
  const p = spawn(process.execPath, ["--input-type=module", "-e", src], { stdio: ["ignore", "pipe", "inherit"] });
  const ready = new Promise((resolve) => p.stdout.once("data", (d) => resolve(String(d).trim())));
  return { p, ready };
}
// N real processes that all start at the same instant. Every one that acquired keeps "sending
// seq 1" (appending its pid to the log) whenever its lock verifies, for 300 ms.
async function contenders(file, n, { handoffLog = null } = {}) {
  const go = Date.now() + 600;
  // Every contender holds what it got until ALL of them have tried (the parent writes `release`).
  // Without that, a contender that a loaded machine spawns late could start after the winner has
  // exited and legitimately take over its dead lock: sequential holders, not a race.
  const release = `${file}.release-${process.pid}-${Math.random().toString(36).slice(2)}`;
  const src = `import fs from "node:fs";
    import { makeServeLock } from ${JSON.stringify(LIB)};
    const l = makeServeLock({ file: ${JSON.stringify(file)}, role: "c" + process.pid });
    const go = Number(process.argv[1]);
    while (Date.now() < go) {}
    const r = l.acquire();
    process.stdout.write(JSON.stringify({ ok: r.ok }) + "\\n");
    const log = ${JSON.stringify(handoffLog)};
    const send = () => { if (r.ok && l.verify() && log) fs.appendFileSync(log, "contender " + process.pid + " seq1\\n"); };
    send();
    const t = setInterval(send, 10);
    const w = setInterval(() => {
      if (!fs.existsSync(${JSON.stringify(release)})) return;
      clearInterval(t); clearInterval(w);
      process.stdout.write(JSON.stringify({ verified: l.verify() }) + "\\n");
    }, 10);`;
  let tried = 0;
  const onTried = () => {
    if (++tried === n) fs.writeFileSync(release, "");
  };
  return Promise.all(
    Array.from({ length: n }, () => new Promise((resolve, reject) => {
      const p = spawn(process.execPath, ["--input-type=module", "-e", src, String(go)], { stdio: ["ignore", "pipe", "inherit"] });
      let out = "";
      let counted = false;
      p.stdout.on("data", (d) => {
        out += d;
        if (!counted && out.includes("\n")) {
          counted = true;
          onTried();
        }
      });
      p.on("error", reject);
      p.on("close", () => {
        if (!counted) onTried();
        const [first, second] = out.trim().split("\n").map((l) => JSON.parse(l));
        resolve({ ok: first?.ok === true, verified: second?.verified === true });
      });
    })),
  );
}
const senders = (log) => (fs.existsSync(log) ? new Set(fs.readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => l.split(" ").slice(0, 2).join(" "))) : new Set());

// ── startup guard basics ───────────────────────────────────────────────────────────────────
test("startup guard: a second server refuses to start while the lock's process is alive", () => {
  const file = tmpLock();
  const a = makeServeLock({ file, role: "headless", ...fake(101) });
  const b = makeServeLock({ file, role: "orca-plugin", ...fake(202) });
  assert.deepEqual(a.acquire(), { ok: true });
  assert.equal((fs.statSync(file).mode & 0o777).toString(8), "600");
  const body = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(body.bootId, "B");
  assert.equal(body.startTime, "T101");
  const r = b.acquire();
  assert.equal(r.ok, false);
  assert.equal(r.holder.role, "headless");
  assert.equal(a.verify(), true);
  assert.equal(b.verify(), false);
});

test("startup guard: a lock whose pid is gone is replaced at startup, and the recovery mutex is cleaned up", () => {
  const file = tmpLock();
  writeLock(file, deadBody());
  const logs = [];
  const b = makeServeLock({ file, role: "headless", ...fake(202, { isAlive: (p) => p === 202 }), log: (m) => logs.push(m) });
  assert.equal(b.acquire().ok, true);
  assert.equal(b.verify(), true);
  assert.match(logs.join("\n"), /replaced a dead lock from orca-plugin pid 999999 \(process gone\)/);
  assert.deepEqual(fs.readdirSync(path.dirname(file)).filter((n) => n.includes("recover")), []);
});

test("startup guard: release removes only our own lock", () => {
  const file = tmpLock();
  const a = makeServeLock({ file, role: "headless", ...fake(101) });
  const b = makeServeLock({ file, role: "orca-plugin", ...fake(202) });
  a.acquire();
  b.acquire();
  b.release();
  assert.equal(fs.existsSync(file), true);
  a.release();
  assert.equal(fs.existsSync(file), false);
});

test('serveMode: only fleets.json "serve": "launchd" hands the host to the LaunchAgent; the default is the plugin', () => {
  assert.equal(serveMode({ serve: "launchd" }), "launchd");
  assert.equal(serveMode({}), "plugin");
  assert.equal(serveMode({ serve: "anything" }), "plugin");
});

// ── P2-1: pid reuse must not wedge the runner ──────────────────────────────────────────────
test("P2-1: a crash-left lock whose pid now belongs to an unrelated live process (sleep) is dead", async () => {
  const s = sleeper();
  try {
    await waitFor(() => processStartTime(s.pid) !== null);
    const file = tmpLock();
    writeLock(file, { token: "crashed", pid: s.pid, role: "headless", bootId: currentBootId(), startTime: processStartTime(s.pid).replace(/:.*/, ":Mon Jan 1 00:00:00 2024") });
    const logs = [];
    const r = makeServeLock({ file, role: "headless", log: (m) => logs.push(m) }).acquire();
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.match(logs.join("\n"), /pid reused \(start time differs\)/);
  } finally {
    s.kill();
  }
});

test("P2-1: the same live pid with its real start time is respected", async () => {
  const s = sleeper();
  try {
    await waitFor(() => processStartTime(s.pid) !== null);
    const file = tmpLock();
    writeLock(file, { token: "live", pid: s.pid, role: "headless", bootId: currentBootId(), startTime: processStartTime(s.pid) });
    assert.equal(makeServeLock({ file, role: "orca-plugin" }).acquire().ok, false);
  } finally {
    s.kill();
  }
});

// These two tests are about a live process that this user may not signal (kill(pid, 0) answers EPERM), for
// example a root-owned pid 1 when seatlink runs as a normal user. They used to use the REAL pid 1, which
// made them depend on the computer: as root kill() succeeds instead of EPERM, and where /proc/1 is hidden
// (hidepid) or unreadable, the start time of pid 1 is null, so `processStartTime(1).replace(...)` threw
// and, by design, a live pid whose start time cannot be read counts as live (P2-b), so the lock was kept.
// Neither is a fault in serve-lock.mjs. The process is now stood in for: "alive, not ours" is isAlive
// returning true (what pidAlive makes of EPERM, proved below), and its start time is given explicitly.
const NOT_OURS = 4_000_001; // any pid other than ours: only the injected answers are used for it
const lockOf = (extra) => ({ token: "x", pid: NOT_OURS, role: "headless", bootId: currentBootId(), startTime: "ticks:500", ...extra });
const standIn = { isAlive: (pid) => pid === NOT_OURS || pidAlive(pid), startTimeOf: (pid) => (pid === NOT_OURS ? "ticks:500" : processStartTime(pid)) };

test("P2-1: pidAlive reads EPERM (the process exists, another user owns it) as alive, ESRCH as gone", () => {
  const real = process.kill;
  try {
    process.kill = () => { throw Object.assign(new Error("not permitted"), { code: "EPERM" }); };
    assert.equal(pidAlive(NOT_OURS), true);
    process.kill = () => { throw Object.assign(new Error("no such process"), { code: "ESRCH" }); };
    assert.equal(pidAlive(NOT_OURS), false);
  } finally {
    process.kill = real;
  }
});

test("P2-1: a lock from an earlier boot is dead even if its pid is alive now (a live pid we may not signal)", () => {
  const file = tmpLock();
  writeLock(file, lockOf({ bootId: "an-earlier-boot" }));
  assert.equal(makeServeLock({ file, role: "headless", ...standIn }).acquire().ok, true);
});

test("P2-1: a live pid we may not signal, with a different start time (same format), is dead; with the same one it is respected", () => {
  const file = tmpLock();
  writeLock(file, lockOf({ startTime: "ticks:never" }));
  assert.equal(makeServeLock({ file, role: "headless", ...standIn }).acquire().ok, true);
  const file2 = tmpLock();
  writeLock(file2, lockOf());
  assert.equal(makeServeLock({ file: file2, role: "headless", ...standIn }).acquire().ok, false);
});

test("P2-1: a live pid whose start time cannot be read is respected, never taken over (why the real pid 1 is not used here)", () => {
  const file = tmpLock();
  writeLock(file, lockOf());
  const unreadable = { isAlive: standIn.isAlive, startTimeOf: (pid) => (pid === NOT_OURS ? null : processStartTime(pid)) };
  assert.equal(makeServeLock({ file, role: "headless", ...unreadable }).acquire().ok, false);
});

// ── P2-b: missing identity + live pid = live ───────────────────────────────────────────────
test("P2-b: a live pid whose lock has no start time (a lock from an older version, or null from a failed read) is respected", async () => {
  const s = sleeper();
  try {
    await waitFor(() => processStartTime(s.pid) !== null);
    for (const body of [{ token: "old", pid: s.pid, role: "headless" }, { token: "nul", pid: s.pid, role: "headless", bootId: currentBootId(), startTime: null }]) {
      const file = tmpLock();
      writeLock(file, body);
      const r = makeServeLock({ file, role: "orca-plugin" }).acquire();
      assert.equal(r.ok, false, JSON.stringify(body));
      assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).token, body.token);
    }
  } finally {
    s.kill();
  }
});

test("P2-b: a start time recorded in another format (e.g. an older version's local-time lstart: format) is respected, not read as reuse", async () => {
  const s = sleeper();
  try {
    await waitFor(() => processStartTime(s.pid) !== null);
    const file = tmpLock();
    writeLock(file, { token: "fmt", pid: s.pid, role: "headless", bootId: currentBootId(), startTime: "lstart:Tue Nov 24 09:54:02 2026" });
    assert.equal(makeServeLock({ file, role: "orca-plugin" }).acquire().ok, false);
  } finally {
    s.kill();
  }
});

test("P2-b: a dead pid with no identity recorded is still dead", () => {
  const file = tmpLock();
  writeLock(file, { token: "y", pid: 999_999, role: "headless" });
  assert.equal(makeServeLock({ file, role: "headless" }).acquire().ok, true);
});

// ── P2-a: start time must not depend on the time zone ──────────────────────────────────────
test("P2-a (mock-darwin): ps runs with TZ=UTC and LC_ALL=C and yields a utc: start time", () => {
  const calls = [];
  const run = (cmd, args, opts) => { calls.push({ cmd, args, env: opts.env }); return "Tue Nov 24 14:54:02 2026   \n"; };
  const st = processStartTime(4242, { platform: "darwin", run });
  assert.equal(st, "utc:Tue Nov 24 14:54:02 2026");
  assert.equal(calls[0].cmd, "/bin/ps");
  assert.deepEqual(calls[0].args, ["-o", "lstart=", "-p", "4242"]);
  assert.equal(calls[0].env.TZ, "UTC");
  assert.equal(calls[0].env.LC_ALL, "C");
});

test("P2-a (mock-linux): /proc starttime ticks, unaffected by time zone", () => {
  const readFile = () => "4242 (node (x)) S 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 987654 19 20";
  assert.equal(processStartTime(4242, { platform: "linux", readFile }), "ticks:987654");
});

test("P2-a (tz, real processes): a holder in one time zone is live to starters in other zones", async () => {
  const file = tmpLock();
  const src = `import { makeServeLock } from ${JSON.stringify(LIB)};
    const l = makeServeLock({ file: ${JSON.stringify(file)}, role: process.env.TZ });
    const r = l.acquire();
    process.stdout.write(JSON.stringify({ ok: r.ok }));
    if (r.ok) setTimeout(() => process.exit(0), 4000);`;
  const run = (tz) => new Promise((resolve) => {
    const p = spawn(process.execPath, ["--input-type=module", "-e", src], { env: { ...process.env, TZ: tz }, stdio: ["ignore", "pipe", "inherit"] });
    let out = "";
    p.stdout.on("data", (d) => { out += d; if (out.includes("}")) resolve({ p, r: JSON.parse(out) }); });
  });
  const holder = await run("America/Los_Angeles");
  assert.equal(holder.r.ok, true);
  for (const tz of ["Asia/Tokyo", "Europe/Berlin", "UTC"]) {
    const c = await run(tz);
    assert.equal(c.r.ok, false, `a starter in ${tz} read the live ${holder.r.ok && "America/Los_Angeles"} holder as dead`);
  }
  holder.p.kill();
});

test("P2-1 (real run-headless.mjs): a lock pointing at a live `sleep` pid does not wedge the runner", async () => {
  const s = sleeper();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seatlink-headless-reuse-"));
  fs.chmodSync(dir, 0o700);
  const cfg = path.join(dir, "fleets.fixture.json");
  fs.writeFileSync(cfg, JSON.stringify({ fleets: [], stream_watch_ms: 0, serve_lock: true }));
  try {
    await waitFor(() => processStartTime(s.pid) !== null);
    writeLock(path.join(dir, "serve.lock"), { token: "crashed", pid: s.pid, role: "headless", bootId: currentBootId(), startTime: processStartTime(s.pid).replace(/:.*/, ":Mon Jan 1 00:00:00 2024") });
    const p = spawn(process.execPath, [HEADLESS], { env: { ...process.env, ORCA_SEATLINK_STATE: dir, ORCA_SEATLINK_CONFIG: cfg }, stdio: "ignore" });
    const exited = new Promise((r) => p.on("close", (code) => r(code)));
    const logFile = path.join(dir, "seatlink.log");
    const served = await waitFor(() => fs.existsSync(logFile) && /acquired as headless/.test(fs.readFileSync(logFile, "utf8")));
    p.kill("SIGTERM");
    const code = await exited;
    const log = fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8") : "";
    assert.equal(served, true, log);
    assert.match(log, /pid reused/);
    assert.equal(code, 0);
    assert.equal(fs.existsSync(path.join(dir, "serve.lock")), false, "clean exit releases the lock");
  } finally {
    s.kill();
  }
});

// ── P1 (addendum): startup recovery race ───────────────────────────────────────────────────
// Hook one starter's fs so that `fn` runs at a chosen instant of its recovery.
const hooked = (when, fn) => {
  let fired = false;
  return new Proxy(fs, {
    get(target, prop) {
      const v = target[prop];
      if (typeof v !== "function") return v;
      return (...a) => {
        if (!fired && when(prop, a)) {
          fired = true;
          fn();
        }
        return v.apply(target, a);
      };
    },
  });
};

test("P1 recovery race (deterministic): stale observer B pauses before recovering, A replaces and serves, C starts: only A ever serves or sends", () => {
  const file = tmpLock();
  writeLock(file, deadBody());
  const isAlive = (p) => p !== 999_999;
  const live = new Set();
  const opts = (pid, extra = {}) => ({ file, pid, bootId: "B", startTimeOf: (p) => `T${p}`, isAlive, live, ...extra });
  const sends = [];
  const serveOnce = (name, l) => {
    const r = l.acquire();
    if (r.ok && l.verify()) sends.push(`${name} seq1`);
    return r;
  };
  const a = makeServeLock({ role: "A", ...opts(101) });
  const c = makeServeLock({ role: "C", ...opts(303) });
  let cResult;
  // B has read the dead lock; just as it goes for the recovery mutex, A runs a whole start and serves.
  const b = makeServeLock({ role: "B", ...opts(202), fsImpl: hooked((prop, args) => prop === "renameSync" && String(args[1]).includes(".recover."), () => assert.equal(serveOnce("A", a).ok, true)) });
  const rb = serveOnce("B", b);
  cResult = serveOnce("C", c); // the third starter, after B gave up
  assert.equal(rb.ok, false);
  assert.match(rb.reason ?? "", /replaced while starting/);
  assert.equal(cResult.ok, false);
  assert.deepEqual(sends, ["A seq1"]);
  assert.equal(a.verify(), true);
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).role, "A");
  // B and A sent and served nothing else, and A was never moved aside: no tombstone, no empty path.
  assert.deepEqual(fs.readdirSync(path.dirname(file)).sort(), ["serve.lock"]);
});

test("P1 recovery race (deterministic): while B holds the recovery mutex, A and C refuse; B alone serves", () => {
  const file = tmpLock();
  writeLock(file, deadBody());
  const isAlive = (p) => p !== 999_999;
  const live = new Set();
  const opts = (pid, extra = {}) => ({ file, pid, bootId: "B", startTimeOf: (p) => `T${p}`, isAlive, live, ...extra });
  const results = {};
  const a = makeServeLock({ role: "A", ...opts(101) });
  const c = makeServeLock({ role: "C", ...opts(303) });
  // B is inside the mutex, about to replace the dead lock, when A and C start.
  const b = makeServeLock({ role: "B", ...opts(202), fsImpl: hooked((prop, args) => prop === "unlinkSync" && args[0] === file, () => { results.a = a.acquire(); results.c = c.acquire(); }) });
  results.b = b.acquire();
  assert.equal(results.a.ok, false);
  assert.equal(results.c.ok, false);
  assert.match(results.a.reason, /recovery in progress/);
  assert.equal(results.b.ok, true);
  assert.equal(b.verify(), true);
});

test("P1 recovery race (real processes): 8 servers started at once over a dead lock — exactly one ever serves or sends", async () => {
  const file = tmpLock();
  writeLock(file, { token: "dead", pid: 999_999, role: "orca-plugin", bootId: currentBootId(), startTime: "lstart:never" });
  const log = `${file}.sends`;
  const runs = await contenders(file, 8, { handoffLog: log });
  assert.equal(runs.filter((r) => r.ok).length, 1, JSON.stringify(runs));
  assert.equal(senders(log).size, 1, `more than one process sent seq 1: ${[...senders(log)]}`);
});

// ── P3: a recovery mutex left by a SIGKILL must not wedge later starts ──────────────────────
const staleMutex = (file, n, owner, { ageMs = 0 } = {}) => {
  const dir = `${file}.recover.${n}`;
  fs.mkdirSync(dir);
  if (owner) fs.writeFileSync(path.join(dir, "owner.json"), JSON.stringify(owner));
  if (ageMs) { const t = new Date(Date.now() - ageMs); fs.utimesSync(dir, t, t); }
  return dir;
};

test("P3: a recovery mutex whose owner is provably dead is skipped (next generation); recovery proceeds and the stale dir is left alone", () => {
  const file = tmpLock();
  writeLock(file, deadBody());
  const stale = staleMutex(file, 0, { pid: 999_998, role: "headless", bootId: "B", startTime: "T999998" });
  const logs = [];
  const r = makeServeLock({ file, role: "headless", ...fake(202, { isAlive: (p) => p === 202 }), log: (m) => logs.push(m) }).acquire();
  assert.equal(r.ok, true);
  assert.match(logs.join("\n"), /skipping stale recovery mutex serve\.lock\.recover\.0 \(process gone, headless pid 999998\)/);
  assert.equal(fs.existsSync(stale), true, "a dead generation is never deleted");
  assert.equal(fs.existsSync(`${file}.recover.1`), false, "our own generation is removed on leaving");
});

test("P3: a recovery mutex whose owner record names an earlier boot or a reused pid is dead", () => {
  for (const [owner, opts] of [
    [{ pid: 101, bootId: "earlier", startTime: "T101" }, {}],
    [{ pid: 101, bootId: "B", startTime: "T-other" }, {}],
  ]) {
    const file = tmpLock();
    writeLock(file, deadBody());
    staleMutex(file, 0, owner, opts);
    assert.equal(makeServeLock({ file, role: "headless", ...fake(202, { isAlive: (p) => p !== 999_999 }) }).acquire().ok, true, JSON.stringify(owner));
  }
});

test("P3: a recovery mutex with a live owner refuses and touches nothing", () => {
  const file = tmpLock();
  writeLock(file, deadBody());
  staleMutex(file, 0, { pid: 101, bootId: "B", startTime: "T101", role: "headless" });
  const r = makeServeLock({ file, role: "headless", ...fake(202, { isAlive: (p) => p !== 999_999 }) }).acquire();
  assert.equal(r.ok, false);
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).token, "dead");
  assert.equal(fs.existsSync(`${file}.recover.1`), false);
});

test("final: a generation is never record-less — a crash before the rename leaves only a temp dir, and the next start proceeds", () => {
  const file = tmpLock();
  writeLock(file, deadBody());
  const isAlive = (p) => p !== 999_999 && p !== 101;
  // The first starter "dies" right before renaming its temp dir into generation 0.
  const crash = new Proxy(fs, { get(t, p) { const v = t[p]; if (typeof v !== "function") return v; return (...a) => { if (p === "renameSync" && String(a[1]).endsWith(".recover.0")) throw Object.assign(new Error("killed"), { code: "EKILLED" }); return v.apply(t, a); }; } });
  assert.throws(() => makeServeLock({ file, role: "crashed", ...fake(101, { isAlive }), fsImpl: crash }).acquire(), /killed/);
  assert.equal(fs.existsSync(`${file}.recover.0`), false, "no generation exists without its owner record");
  assert.equal(makeServeLock({ file, role: "headless", ...fake(202, { isAlive }) }).acquire().ok, true);
});

test("final: an empty generation left by an older build (SIGKILL between mkdir and record) no longer wedges starts", () => {
  const file = tmpLock();
  writeLock(file, deadBody());
  staleMutex(file, 0, null, { ageMs: 3_600_000 });
  assert.equal(makeServeLock({ file, role: "headless", ...fake(202, { isAlive: (p) => p !== 999_999 }) }).acquire().ok, true);
});

test("final: a generation without an owner record that cannot be replaced refuses and logs its path", () => {
  const file = tmpLock();
  writeLock(file, deadBody());
  const dir = staleMutex(file, 0, null);
  fs.writeFileSync(path.join(dir, "junk"), "x"); // non-empty, so rename cannot replace it
  const logs = [];
  const r = makeServeLock({ file, role: "headless", ...fake(202, { isAlive: (p) => p !== 999_999 }), log: (m) => logs.push(m) }).acquire();
  assert.equal(r.ok, false);
  assert.ok(logs.some((m) => m.includes(dir) && /no owner record/.test(m)), logs.join("\n"));
});

test("P3 (deterministic): two starters past the same stale mutex — only one ever holds the lock", () => {
  const file = tmpLock();
  writeLock(file, deadBody());
  staleMutex(file, 0, { pid: 999_998, bootId: "B", startTime: "T999998" });
  const isAlive = (p) => p !== 999_999 && p !== 999_998;
  const live = new Set();
  const opts = (pid, extra = {}) => ({ file, pid, bootId: "B", startTimeOf: (p) => `T${p}`, isAlive, live, ...extra });
  const a = makeServeLock({ role: "A", ...opts(101) });
  let ra;
  // B has skipped generation 0 and is about to create generation 1 when A runs its whole start.
  const b = makeServeLock({ role: "B", ...opts(202), fsImpl: hooked((prop, args) => prop === "renameSync" && String(args[1]).endsWith(".recover.1"), () => { ra = a.acquire(); }) });
  const rb = b.acquire();
  assert.equal(ra.ok, true);
  assert.equal(rb.ok, false);
  assert.equal(a.verify(), true);
});

test("P3 (real run-headless.mjs): a mutex left by a SIGKILLed starter does not make every restart exit 75", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seatlink-headless-mutex-"));
  fs.chmodSync(dir, 0o700);
  const cfg = path.join(dir, "fleets.fixture.json");
  fs.writeFileSync(cfg, JSON.stringify({ fleets: [], stream_watch_ms: 0, serve_lock: true }));
  const lockFile = path.join(dir, "serve.lock");
  writeLock(lockFile, { token: "crashed", pid: 999_999, role: "headless", bootId: currentBootId(), startTime: "utc:never" });
  // The starter that crashed inside the mutex: a real process, now gone.
  const k = spawn("/bin/sleep", ["30"], { stdio: "ignore" });
  await waitFor(() => processStartTime(k.pid) !== null);
  staleMutex(lockFile, 0, { pid: k.pid, role: "headless", bootId: currentBootId(), startTime: processStartTime(k.pid) });
  k.kill("SIGKILL");
  await new Promise((r) => k.on("close", r));
  const p = spawn(process.execPath, [HEADLESS], { env: { ...process.env, ORCA_SEATLINK_STATE: dir, ORCA_SEATLINK_CONFIG: cfg }, stdio: "ignore" });
  const exited = new Promise((r) => p.on("close", (code) => r(code)));
  const logFile = path.join(dir, "seatlink.log");
  const served = await waitFor(() => fs.existsSync(logFile) && /acquired as headless/.test(fs.readFileSync(logFile, "utf8")));
  p.kill("SIGTERM");
  const code = await exited;
  const log = fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8") : "";
  assert.equal(served, true, log);
  assert.match(log, /skipping stale recovery mutex/);
  assert.equal(code, 0);
});

// ── round-2 probes as regressions ──────────────────────────────────────────────────────────
test("P1-A regression (real processes): a frozen holder with an hours-old lock keeps it; no contender starts, so seq 1 has one sender", async () => {
  const file = tmpLock();
  const handoffs = `${file}.handoffs`;
  const holder = holderProcess(file, { handoffLog: handoffs, hold: 3_000 });
  assert.equal(await holder.ready, "ready");
  const old = new Date(Date.now() - 6 * 3_600_000);
  fs.utimesSync(file, old, old); // no heartbeat for six hours: under the cut this means nothing
  holder.p.kill("SIGSTOP"); // frozen, pid alive
  const runs = await contenders(file, 4, { handoffLog: handoffs });
  holder.p.kill("SIGCONT");
  await new Promise((r) => setTimeout(r, 200));
  holder.p.kill();
  assert.deepEqual(runs.map((r) => r.ok), [false, false, false, false]);
  assert.deepEqual([...senders(handoffs)], ["holder seq1"]);
});

test("P1-B regression (real processes): eight contenders against a live holder all refuse; the holder's lock is never touched", async () => {
  const file = tmpLock();
  const holder = holderProcess(file, { hold: 3_000 });
  assert.equal(await holder.ready, "ready");
  const before = fs.readFileSync(file, "utf8");
  const ino = fs.statSync(file).ino;
  const runs = await contenders(file, 8);
  assert.equal(runs.filter((r) => r.ok).length, 0, JSON.stringify(runs));
  assert.equal(fs.readFileSync(file, "utf8"), before);
  assert.equal(fs.statSync(file).ino, ino, "the live holder's lock was moved or replaced");
  holder.p.kill();
});

// ── guardServe ─────────────────────────────────────────────────────────────────────────────
function timers() {
  const t = { intervals: [], timeouts: [] };
  return {
    t,
    setIntervalImpl: (cb, ms) => (t.intervals.push({ cb, ms }), t.intervals.length),
    clearIntervalImpl: (id) => { if (t.intervals[id - 1]) t.intervals[id - 1].cleared = true; },
    setTimeoutImpl: (cb, ms) => (t.timeouts.push({ cb, ms }), t.timeouts.length),
    clearTimeoutImpl: (id) => { if (t.timeouts[id - 1]) t.timeouts[id - 1].cleared = true; },
  };
}

test("guardServe: refused at startup = never serves and polls nothing (no takeover later)", () => {
  const file = tmpLock();
  makeServeLock({ file, role: "headless", ...fake(101) }).acquire();
  const lock = makeServeLock({ file, role: "orca-plugin", ...fake(202) });
  const tm = timers();
  const events = [];
  const g = guardServe({ lock, onServe: () => events.push("serve"), onLost: () => events.push("lost"), onRefused: () => events.push("refused"), ...tm });
  assert.deepEqual(events, ["refused"]);
  assert.equal(g.serving, false);
  assert.equal(tm.t.intervals.length + tm.t.timeouts.length, 0, "a refused server must not poll for the lock");
});

test("guardServe: a lock that can no longer be verified (EIO) stops serving once and is not retried", () => {
  const file = tmpLock();
  let broken = false;
  const eio = new Proxy(fs, {
    get(target, prop) {
      const v = target[prop];
      if (typeof v !== "function") return v;
      return (...a) => {
        if (broken && (prop === "statSync" || prop === "readFileSync")) throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
        return v.apply(target, a);
      };
    },
  });
  const lock = makeServeLock({ file, role: "headless", fsImpl: eio });
  const tm = timers();
  const events = [];
  const g = guardServe({ lock, onServe: () => events.push("serve"), onLost: () => events.push("lost"), ...tm });
  assert.equal(tm.t.intervals[0].ms, LOCK_CHECK_MS);
  tm.t.intervals[0].cb();
  assert.deepEqual(events, ["serve"]);
  broken = true;
  tm.t.intervals[0].cb();
  assert.deepEqual(events, ["serve", "lost"]);
  assert.equal(g.serving, false);
  assert.equal(tm.t.intervals[0].cleared, true);
  assert.equal(tm.t.timeouts.length, 0);
});

test("guardServe: an acquire that throws (EACCES) never throws out and is retried with backoff", () => {
  let fail = true;
  const lock = {
    acquire() { if (fail) throw Object.assign(new Error("EACCES"), { code: "EACCES" }); return { ok: true }; },
    verify: () => true, release() {},
  };
  const tm = timers();
  const events = [];
  const logs = [];
  assert.doesNotThrow(() => guardServe({ lock, log: (m) => logs.push(m), onServe: () => events.push("serve"), onLost() {}, ...tm }));
  assert.equal(tm.t.timeouts.length, 1);
  assert.equal(tm.t.timeouts[0].ms, 2 * LOCK_CHECK_MS);
  tm.t.timeouts[0].cb();
  assert.equal(tm.t.timeouts[1].ms, 4 * LOCK_CHECK_MS, "backoff doubles");
  fail = false;
  tm.t.timeouts[1].cb();
  assert.deepEqual(events, ["serve"]);
  assert.ok(logs.some((m) => /retry in/.test(m)));
});

// ── final push: the X/Y/Q two-holder race (adversarial review) ───────────────────────────
// A fs whose hooks run at chosen calls: { when(prop, args, n) -> bool, before?: fn, after?: fn }.
const scripted = (hooks) => {
  const counts = {};
  return new Proxy(fs, {
    get(target, prop) {
      const v = target[prop];
      if (typeof v !== "function") return v;
      return (...a) => {
        counts[prop] = (counts[prop] ?? 0) + 1;
        const hit = hooks.filter((h) => !h.fired && h.when(prop, a, counts[prop]));
        for (const h of hit) if (h.before) { h.fired = true; h.before(); }
        const r = v.apply(target, a);
        for (const h of hit) if (h.after) { h.fired = true; h.after(); }
        return r;
      };
    },
  });
};

test("X/Y/Q regression: a generation that vanished is retried, not skipped, so Y and Q never both hold the lock", () => {
  const file = tmpLock();
  const gen0 = `${file}.recover.0`;
  // 1. X observed dead D1; meanwhile D1 became D2 (also dead), and X holds generation 0.
  writeLock(file, deadBody({ token: "D2" }));
  const isAlive = (p) => p !== 999_999;
  const live = new Set();
  const opts = (pid, extra = {}) => ({ file, pid, bootId: "B", startTimeOf: (p) => `T${p}`, isAlive, live, ...extra });
  const q = makeServeLock({ role: "Q", ...opts(303) });
  let rq = null;
  const sends = [];
  const y = makeServeLock({
    role: "Y",
    ...opts(202),
    fsImpl: scripted([
      // 2. Y gets EEXIST on generation 0 (X is in it).
      { when: (p, a) => p === "renameSync" && a[1] === gen0, before: () => { fs.mkdirSync(gen0); fs.writeFileSync(path.join(gen0, "owner.json"), JSON.stringify({ pid: 101, role: "X", bootId: "B", startTime: "T101" })); } },
      // 3. X refuses (D2 is not D1) and removes generation 0 just before Y reads its owner.
      { when: (p, a) => p === "readFileSync" && a[0] === path.join(gen0, "owner.json"), before: () => fs.rmSync(gen0, { recursive: true, force: true }) },
      // 5. Q starts just as Y is about to replace D2.
      { when: (p, a) => p === "unlinkSync" && a[0] === file, before: () => { rq = q.acquire(); if (rq.ok && q.verify()) sends.push("Q seq1"); } },
    ]),
  });
  const ry = y.acquire();
  if (ry.ok && y.verify()) sends.push("Y seq1");
  assert.equal([ry.ok, rq?.ok].filter(Boolean).length <= 1, true, `two holders: Y=${ry.ok} Q=${rq?.ok}`);
  assert.equal(sends.length, 1, JSON.stringify(sends));
  assert.equal(y.verify() || q.verify(), true, "one of them serves");
  assert.equal(fs.existsSync(`${file}.recover.1`), false, "Y must not have skipped to generation 1");
});

test("unlink re-check: a lock replaced between the in-mutex re-read and the unlink is not deleted", () => {
  const file = tmpLock();
  writeLock(file, deadBody());
  let swapped = false;
  const isAlive = (p) => p !== 999_999;
  const y = makeServeLock({
    role: "Y",
    file, pid: 202, bootId: "B", startTimeOf: (p) => `T${p}`, isAlive, live: new Set(),
    // After Y's second read of the lock (the in-mutex re-read), a live server's lock appears.
    fsImpl: scripted([{ when: (p, a, n) => p === "readFileSync" && a[0] === file && n >= 2 && !swapped, after: () => { swapped = true; fs.unlinkSync(file); writeLock(file, { token: "Q-live", pid: 303, role: "Q", bootId: "B", startTime: "T303" }); } }]),
  });
  const r = y.acquire();
  assert.equal(swapped, true);
  assert.equal(r.ok, false);
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).token, "Q-live", "the live lock was deleted by path");
});

// ── final scope: the lock is opt-in; the default is inert (server) ──────────────────────────
test("default config (no serve_lock): the real run-headless.mjs creates no lock and no mutex, ignores an existing lock, exits 0", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seatlink-headless-default-"));
  fs.chmodSync(dir, 0o700);
  const cfg = path.join(dir, "fleets.fixture.json");
  fs.writeFileSync(cfg, JSON.stringify({ fleets: [], stream_watch_ms: 0 }));
  const run = async (prep) => {
    prep?.();
    const p = spawn(process.execPath, [HEADLESS], { env: { ...process.env, ORCA_SEATLINK_STATE: dir, ORCA_SEATLINK_CONFIG: cfg }, stdio: "ignore" });
    const exited = new Promise((r) => p.on("close", (code) => r(code)));
    const logFile = path.join(dir, "seatlink.log");
    const started = await waitFor(() => fs.existsSync(logFile) && /started:/.test(fs.readFileSync(logFile, "utf8")));
    p.kill("SIGTERM");
    return { code: await exited, started, log: fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8") : "" };
  };
  const a = await run();
  assert.equal(a.started, true, a.log);
  assert.equal(a.code, 0);
  assert.deepEqual(fs.readdirSync(dir).filter((n) => n.startsWith("serve.lock")), [], "default must create no lock or mutex");
  assert.doesNotMatch(a.log, /serve lock/);
  // A lock held by a live process (as an opted-in server would leave) is ignored by default: no exit 75.
  fs.rmSync(path.join(dir, "seatlink.log"));
  const b = await run(() => writeLock(path.join(dir, "serve.lock"), { token: "t", pid: process.pid, role: "headless", bootId: currentBootId(), startTime: processStartTime(process.pid) }));
  assert.equal(b.started, true, b.log);
  assert.equal(b.code, 0);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "serve.lock"), "utf8")).token, "t", "default never touches a lock");
});

// PR #35 review findings on lib/serve-lock.mjs.
const readFails = (code = "EIO") => new Proxy(fs, {
  get(target, prop) {
    const v = target[prop];
    if (typeof v !== "function") return v;
    // Only reads of file contents fail; stat, open, rename and unlink still work.
    return (...a) => {
      if (prop === "readFileSync") throw Object.assign(new Error(`${code}: i/o error, read`), { code });
      return v.apply(target, a);
    };
  },
});

test("serve-lock.mjs:136: a lock whose contents cannot be read (EIO) is never treated as malformed and replaced, however old", () => {
  const file = tmpLock();
  const a = makeServeLock({ file, role: "headless", ...fake(101) });
  assert.equal(a.acquire().ok, true);
  const old = new Date(Date.now() - 10 * 60_000); // well past the 60 s malformed-lock grace
  fs.utimesSync(file, old, old);
  const before = fs.readFileSync(file, "utf8");
  const b = makeServeLock({ file, role: "orca-plugin", ...fake(202), fsImpl: readFails() });
  // An I/O error reaches guardServe's acquisition backoff; it is not a verdict on the lock.
  assert.throws(() => b.acquire(), (e) => e.code === "EIO");
  assert.equal(b.held, false);
  assert.equal(fs.readFileSync(file, "utf8"), before, "the live holder's lock is untouched");
  assert.equal(a.verify(), true, "the live holder still verifies");
  assert.deepEqual(fs.readdirSync(path.dirname(file)).filter((n) => n.includes(".recover")), [], "no recovery was attempted");
  a.release();
});

test("serve-lock.mjs:136: a lock that reads fine but is not JSON (a starter crashed mid-write) is still replaced after the grace", () => {
  const file = tmpLock();
  fs.writeFileSync(file, '{"token": "half', { mode: 0o600 });
  const old = new Date(Date.now() - 10 * 60_000);
  fs.utimesSync(file, old, old);
  const b = makeServeLock({ file, role: "orca-plugin", ...fake(202) });
  assert.equal(b.acquire().ok, true);
  assert.equal(b.verify(), true);
  b.release();
});

test("serve-lock.mjs:171: boot ids in different formats (bootsessionuuid vs kern.boottime fallback) are not proof of a reboot", () => {
  const file = tmpLock();
  const a = makeServeLock({ file, role: "headless", ...fake(101, { bootId: "5EED00B0-0000-4000-8000-0000000000B0" }) });
  assert.equal(a.acquire().ok, true);
  // Same boot, but this starter's UUID lookup failed and it fell back to kern.boottime.
  const b = makeServeLock({ file, role: "orca-plugin", ...fake(202, { bootId: "boottime:1764000000" }) });
  const r = b.acquire();
  assert.equal(r.ok, false, "a live holder with a matching start time must be respected");
  assert.equal(a.verify(), true);
  // And the reverse direction.
  a.release();
  const c = makeServeLock({ file, role: "headless", ...fake(101, { bootId: "boottime:1764000000" }) });
  assert.equal(c.acquire().ok, true);
  const d = makeServeLock({ file, role: "orca-plugin", ...fake(202, { bootId: "5EED00B0-0000-4000-8000-0000000000B0" }) });
  assert.equal(d.acquire().ok, false);
  assert.equal(c.verify(), true);
  c.release();
});

test("serve-lock.mjs:171: boot ids in the same format that differ still mark an earlier boot", () => {
  const file = tmpLock();
  writeLock(file, { token: "old-boot", pid: 101, role: "headless", bootId: "boottime:1700000000", startTime: "T101" });
  const b = makeServeLock({ file, role: "orca-plugin", ...fake(202, { bootId: "boottime:1764000000" }) });
  assert.equal(b.acquire().ok, true);
  b.release();
});
