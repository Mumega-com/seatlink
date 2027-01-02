#!/usr/bin/env python3
"""Kill-witness pass: break each safety guard in a temp copy and require a test to go red.

    python3 test/kill-witness.py        # exit status = number of surviving mutations

A guard no test notices being removed is not tested, whatever the coverage says.
"""
import shutil, signal, subprocess, tempfile, os, sys, glob
signal.signal(signal.SIGTERM, lambda *_: sys.exit(1))  # so that `finally` below runs
src = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
M = [
 ("host key private permissions", "lib/channel.mjs", 'if (!st.isFile() || (st.mode & 0o077) !== 0 || (process.getuid && st.uid !== process.getuid())) return null;', ''),
 ("host key refuses symlinks", "lib/channel.mjs", 'fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK', 'fs.constants.O_RDONLY | fs.constants.O_NONBLOCK'),
 ("bearer weld requires opt-in", "lib/mupot.mjs", 'if (spec.auth_mode !== "bearer") return { ok: false, reason: "bearer_disabled", bound: null };', ''),
 ("bearer stream requires opt-in", "lib/mupot.mjs", 'if (spec.auth_mode !== "bearer") {', 'if (false) {'),
 ("OAuth harness default", "lib/auth.mjs", '?? "oauth-harness";', '?? "bearer";'),
 ("OAuth refuses legacy SSE", "lib/auth.mjs", 'if (mode === "oauth-harness" && transport !== "channel") {', 'if (false) {'),
 ("ticket exception stays private", "lib/channel.mjs", '''} catch {
        // WebSocket implementations may put the connect URL (including its ticket) in an
        // exception. Never persist upstream exception text at this credential boundary.
        log("fleet channel: connection failed");''', '''} catch (e) {
        log(`fleet channel: ${e.message}`);'''),
 ("server diagnostics stay private", "lib/channel.mjs", 'const serverReason = (value) => SERVER_REASONS.has(value) ? value : "unspecified";', 'const serverReason = (value) => value;'),
 ("body strip at boundary", "lib/hints.mjs", "for (const k of HINT_FIELDS) h[k] = raw[k] ?? null;", "Object.assign(h, raw);"),
 ("hint floor (replay)", "lib/hints.mjs", "if (!h || h.seq <= this.floor || this.ids.has(h.id)) return false;", "if (!h || this.ids.has(h.id)) return false;"),
 ("tracking cap", "lib/hints.mjs", "if (this.ids.size < this.max) this.ids.set(h.id, h);", "this.ids.set(h.id, h);"),
 ("busy defer", "lib/seat.mjs", "if (BUSY.has(this.status)) {", "if (false) {"),
 ("observe no-touch", "lib/seat.mjs", "if (!this.live) return this.observe();", ""),
 ("receipt whitelist", "lib/state.mjs", 'if (!RECEIPT_KINDS.has(kind)) throw new Error(`unknown receipt kind ${kind}`);', ""),
 ("unsubscribed-agent frame drop", "lib/channel.mjs", "if (!active.has(f.agent)) {", "if (false) {"),
 ("ready only for requested agents", "lib/channel.mjs", "if (!pending.has(r.agent)) continue;", ""),
 ("ticket agents limited to requested", "lib/channel.mjs", "agents: body.agents.filter((a) => asked.has(a)),", "agents: body.agents,"),
 ("channel_unavailable stops", "lib/channel.mjs", 'return "stop";\n      }\n      if (t.retry)', 'return "retry";\n      }\n      if (t.retry)'),
 ("html reply = channel_unavailable", "lib/channel.mjs", "(res.ok && html)", "false"),
 ("ticket never follows redirects", "lib/channel.mjs", 'redirect: "manual",\n    });', '});'),
 ("401 not retried", "lib/channel.mjs", 'if (res.status === 401) return { ok: false, reason: "host_key_refused" };', 'if (res.status === 401) return { ok: false, reason: "host_key_refused", retry: true };'),
 ("no identity, no request", "lib/channel.mjs", 'if (!identity?.tenant || !identity?.hostAgentId || !identity?.key) {', 'if (false) {'),
 ("dead agents not re-requested", "lib/channel.mjs", "let want = [...bySeatAgent.keys()].filter((a) => !dead.has(a));", "let want = [...bySeatAgent.keys()];"),
 ("revoked stops hints", "lib/channel.mjs", "active.delete(f.agent);\n", ""),
 ("keepalive closes half-open", "lib/channel.mjs", 'ws.close(4000, "keepalive");', ""),
 ("keepalive on by default", "lib/channel.mjs", "keepaliveMs = DEFAULT_KEEPALIVE_MS,", "keepaliveMs = 0,"),
 ("signature over canonical bytes", "lib/channel.mjs", "const list = [...new Set(agents)].sort().join(\",\");", "const list = agents.join(\",\");"),
 ("herdr fence per UUID", "lib/service.mjs", "const heldByHerdr = (uuid) => herdr && (herdrOwns === null || herdrOwns.has(uuid));", "const heldByHerdr = (uuid) => false;"),
 ("herdr roster unreadable fails closed", "lib/service.mjs", "(herdrOwns === null || herdrOwns.has(uuid))", "(herdrOwns !== null && herdrOwns.has(uuid))"),
 ("channel seat with a token still welds", "lib/service.mjs", 'if (seat.via === "channel" && !seat.spec.mupot_token_file) {', 'if (seat.via === "channel") {'),
 ("ticket in the connect URL", "lib/channel.mjs", "new WebSocketImpl(channelUrl(api, t.ticket))", "new WebSocketImpl(channelUrl(api))"),
 ("64-agent channel cap", "lib/channel.mjs", "if (want.length > MAX_AGENTS_PER_CHANNEL) {", "if (false) {"),
 ("close code named", "lib/channel.mjs", 'done(CLOSE_REASONS[ev?.code] ? `closed_${CLOSE_REASONS[ev.code]}` : "close")', 'done("close")'),
 ("adopt: one pane one seat", "lib/adopt.mjs", 'return { ok: false, reason: "terminal_bound_to_other_seat", other };', ""),
 ("adopt: no stealing a live binding", "lib/adopt.mjs", "if (alive && !force)", "if (false)"),
 ("adopt: needs tab/leaf/worktree", "lib/adopt.mjs", 'if (!t?.worktreeId || !t?.tabId || !t?.leafId) return { ok: false, reason: "terminal_unresolved" };', ""),
 ("adopt: host check", "lib/adopt.mjs", 'if (fleet.host && host && fleet.host !== host) return { ok: false, reason: "wrong_host" };', ""),
 ("worktree scoping", "lib/registry.mjs", "if (worktreeId && hit.worktreeId !== worktreeId) return null;", ""),
 ("probe: timeout not from --timeout-ms echo", "lib/probe-classify.mjs", "return String(msg ?? \"\").replace(/--timeout-ms(?:\\s*=\\s*|\\s+)\\S+/gi, \"\");", "return String(msg ?? \"\");"),
 ("probe: timeout log never says stale", "lib/probe-classify.mjs", 'case "timeout":\n      return `${seat}: idle probe timeout${d}; leaving mail pending`;', 'case "timeout":\n      return `${seat}: idle probe hit a stale handle${d}; leaving mail pending`;'),
 ("probe: FORBIDDEN is permission_denied", "lib/probe-classify.mjs", '''if (
    code === "FORBIDDEN" ||
    /\\brequired permission\\b/i.test(msg) ||
    /\\bpermission missing\\b/i.test(msg) ||
    /\\bforbidden\\b/i.test(msg) ||
    /\\bunauthorized\\b/i.test(msg) ||
    /\\baccess denied\\b/i.test(msg)
  ) {
    return "permission_denied";
  }''', '''if (
    /\\brequired permission\\b/i.test(msg) ||
    /\\bpermission missing\\b/i.test(msg) ||
    /\\bmissing\\b/i.test(msg)
  ) {
    return "missing_handle";
  }'''),
 ("probe: empty list incomplete not missing", "lib/probe-classify.mjs", "if (!Array.isArray(terminals) || terminals.length === 0) return \"incomplete_inventory\";", "if (!Array.isArray(terminals)) return \"incomplete_inventory\";"),
 ("probe: stable pane identity both sides", "lib/probe-classify.mjs", "if (!hasStablePaneId(target)) return \"unknown\";\n\n  const byPane = terminals.find(\n    (t) => hasStablePaneId(t) && t.tabId === target.tabId && t.leafId === target.leafId,\n  );", "if (false) return \"unknown\";\n\n  const byPane = terminals.find(\n    (t) => t?.tabId === target.tabId && t?.leafId === target.leafId,\n  );"),
 ("probe: mayRebind only missing/stale", "lib/probe-classify.mjs", 'return kind === "missing_handle" || kind === "stale_handle";', "return true;"),
 ("probe: lost deadline is timeout_unproven", "lib/probe-classify.mjs", 'if (isLostExecDeadlineProvenance(err, msg)) {\n    return { kind: "unknown", reason: "timeout_unproven" };\n  }', 'if (isLostExecDeadlineProvenance(err, msg)) {\n    return { kind: "timeout" };\n  }'),
 ("probe: malformed nonempty inventory", "lib/probe-classify.mjs", 'if (valid.length !== terminals.length) return "malformed_inventory";', 'if (valid.length === 0) return "malformed_inventory";'),
 ("usage: off unless exactly true", "run-headless.mjs", "config.usage_report === true ?", "config.usage_report ?"),
 ("usage: only whitelisted Orca fields", "lib/orca.mjs", "const windowOf = (w) => (isObject(w) ? { usedPercent: w.usedPercent, windowMinutes: w.windowMinutes, resetsAt: w.resetsAt } : null);", "const windowOf = (w) => (isObject(w) ? { ...w } : null);"),
 ("usage: Orca's error text stays inside", "lib/orca.mjs", 'throw plainError("orca account list failed", e);', "throw e;"),
 ("usage: closed pool list", "lib/usage-report.mjs", 'if (typeof pool !== "string" || !POOL.test(pool)) return null;', ""),
 ("usage: status must be ok", "lib/usage-report.mjs", 'if (r?.status !== "ok") continue;', "if (!r) continue;"),
 ("usage: mupot's words stay private", "lib/usage-report.mjs", "CODES.has(answer?.error) ? answer.error", "answer?.error ? answer.error"),
 ("usage: the model's week is Claude's only", "lib/usage-report.mjs", 'if (slot === "weekly" && key === "claude")', 'if (slot === "weekly")'),
 ("usage: a refused request is not the reading's fault", "lib/usage-report.mjs", 'ABOUT_THE_REPORT.has(reason) ? "bad" : "rejected"', '"bad"'),
 ("usage: a refused reading stays said", "lib/usage-report.mjs", "refused ??= before?.no;", ""),
 ("usage: blocked while stopping or unlocked", "run-headless.mjs", "orca, log, service, blocked: fenced }", "orca, log, service }"),
 ("usage: Orca is given 15 seconds", "lib/orca.mjs", "async accountRateLimits(timeoutMs = 15_000)", "async accountRateLimits(timeoutMs = 30_000)"),
 ("usage: Orca is asked as nobody", "lib/orca.mjs", 'r = await run(["account", "list"], timeoutMs, { cwd: "/", env: anonymousEnv() });', 'r = await run(["account", "list"], timeoutMs, { cwd: "/", env: process.env });'),
 ("usage: a round that throws does not end", "lib/usage-report.mjs", '''    try {
      next = await round();
    } catch {
      next = { state: "trouble", reason: "error" };
    }''', "    next = await round();"),
 ("usage: one reading's trouble holds no other back", "lib/usage-report.mjs", 'if (r.state === "trouble" && r.reason !== "network") {', "if (false) {"),
 ("usage: nobody answers, one try", "lib/usage-report.mjs", 'r.state === "trouble" && r.reason !== "network"', 'r.state === "trouble"'),
 ("usage: never a second fleet", "lib/usage-report.mjs", "if (managed) return managed;", "if (managed?.host_key_file) return managed;"),
 ("usage: no key, no request", "lib/usage-report.mjs", 'if (!key) return { state: "no_host_key" };', ""),
]
bad = 0
for name, f, old, new in M:
    d = tempfile.mkdtemp()
    shutil.copytree(src, d, dirs_exist_ok=True)
    p = os.path.join(d, f); s = open(p).read()
    if old not in s:
        print(f"?? {name}: pattern not found"); bad += 1; continue
    open(p, "w").write(s.replace(old, new, 1))
    # A process group of its own, ended after every mutation: nothing a run started stays behind.
    r = subprocess.Popen(["node", "--test", "--test-timeout=4000", *sorted(glob.glob("test/*.test.mjs", root_dir=d))], cwd=d, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
                         env={**os.environ, "ORCA_SEATLINK_STATE": tempfile.mkdtemp()}, start_new_session=True)
    try:
        out = r.communicate(timeout=120)[0]
        killed = r.returncode != 0 or any(l.startswith("not ok") for l in out.splitlines())
    except subprocess.TimeoutExpired:
        killed = True  # a run that never ends has noticed too
    finally:
        try:
            os.killpg(r.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
    print(("KILLED  " if killed else "SURVIVED") + f" {name}")
    bad += 0 if killed else 1
    shutil.rmtree(d)
sys.exit(bad)
