// Orca side: a thin wrapper over the `orca` CLI.
//
// Why the CLI and not the plugin host's `terminal.sendText`: the host API only types into a
// terminal of the FOCUSED worktree (it throws "terminal is outside the active worktree"), so it
// cannot reach a fleet workspace in the background. The CLI goes through the runtime socket and
// has no focus rule, and its prompt send returns a durable receipt (`turn_started`).

import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

// Inside the plugin host, process.execPath is the Orca Electron binary and PATH is a minimal
// GUI PATH, so resolve the bundled wrapper from the app bundle rather than trusting PATH.
// pathFirst is for the background service: the first folder of its PATH is the one where
// `seatlink service install` found Orca, so an `orca` there beats the usual places.
export function resolveOrcaCli({ pathFirst = false, env = process.env, exists = fs.existsSync } = {}) {
  const m = process.execPath.match(/^(.*\.app)\/Contents\/MacOS\//);
  if (m) {
    const bundled = path.join(m[1], "Contents/Resources/bin/orca");
    if (fs.existsSync(bundled)) return bundled;
  }
  if (pathFirst && String(env.PATH ?? "").split(path.delimiter).some((d) => path.isAbsolute(d) && exists(path.join(d, "orca")))) return "orca";
  for (const p of ["/opt/homebrew/bin/orca", "/usr/local/bin/orca"]) if (exists(p)) return p;
  return "orca";
}

// Bound on each fallback probe so a wedged runtime cannot stall an idle check.
const FALLBACK_MS = 3_000;
// The only harness whose idle check may fall back to `worktree ps` (it never reports tui-idle).
export const FALLBACK_HARNESS = "cursor";

// The most `agent read` may answer with; 20 entries are a few kilobytes.
const CONVERSATION_BYTES = 2 * 1024 * 1024;
const MAIL_ID = /^msg_[0-9a-f]{12}$/;
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_:-]{0,199}$/;
const isObject = (x) => typeof x === "object" && x !== null && !Array.isArray(x);
// Orca variables that make a CLI call speak as a particular terminal, pane or chat session.
export const CALLER_IDENTITY_ENV = /^ORCA_(TERMINAL_HANDLE|PANE_KEY|TAB_ID|WORKTREE_ID|WORKSPACE_ID|CLI_CWD|AGENT_SESSION_ID|STRUCTURED_SESSION|AGENT_LAUNCH_TOKEN|AGENT_TEAMS_[A-Z_]+)$/;
export function anonymousEnv(env = process.env) {
  return Object.fromEntries(Object.entries(env).filter(([k]) => !CALLER_IDENTITY_ENV.test(k) && k !== "CODEX_THREAD_ID"));
}

// Only structured PRs for this exact dispatch, checked against its workspace's registered remote.
export function dispatchPrUrl(items, dispatchId, remoteUrl) {
  if (typeof remoteUrl !== "string") return null;
  const remote = /^(?:https:\/\/github\.com\/|git@github\.com:)([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i.exec(remoteUrl);
  if (!remote) return null;
  const records = (Array.isArray(items) ? items : []).filter((i) => i?.dispatchId === dispatchId && i?.pr);
  if (records.some(i => i.pr.state !== "open")) return null;
  const candidates = records.map((i) => i.pr.url).filter((u) => typeof u === "string" && u);
  const urls = [...new Set(candidates)];
  if (urls.length !== 1) return null;
  const pr = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/([1-9][0-9]*)$/i.exec(urls[0]);
  return pr && pr[1].toLowerCase() === remote[1].toLowerCase() ? urls[0] : null;
}

// An error that carries only a fixed text and Orca's error code, never the CLI's own message.
function plainError(text, e) {
  const err = new Error(text);
  if (typeof e?.code === "string" || typeof e?.code === "number") err.code = e.code;
  return err;
}

export function makeOrca({ cli = resolveOrcaCli(), exec = execFile } = {}) {
  const run = (args, timeoutMs = 30_000, extra = {}) =>
    new Promise((resolve, reject) => {
      exec(cli, [...args, "--json"], { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024, ...extra }, (err, stdout) => {
        let parsed = null;
        try {
          parsed = JSON.parse(stdout);
        } catch {
          // fall through to the error below
        }
        if (parsed?.ok) return resolve(parsed.result);
        const code = parsed?.error?.code || (err ? err.code : "bad_output");
        const e = new Error(`orca ${args.slice(0, 2).join(" ")}: ${parsed?.error?.message || err?.message || "no JSON"}`);
        e.code = code;
        // The orchestration request id of a mutation that may have reached the runtime: replaying
        // it with --retry-request returns its recorded outcome instead of applying it twice.
        const rid = parsed?.error?.data?.orchestrationRequestId;
        if (typeof rid === "string" && rid) e.requestId = rid;
        reject(e);
      });
    });

  return {
    // Orca mail to an agent address: `bot:<id>` (a bot's Home Chat, or `chat`) or
    // `orca_session_id:<id>` (a structured chat). `from` names the sender explicitly; `retryRequest`
    // replays an earlier attempt by its request id instead of sending again. Returns
    // { accepted: true, messageId, requestId, verified } or { accepted: false }. Orca answering
    // ok:true means the runtime committed the mail; `verified` says whether a message id came back.
    async sendMail({ to, type, chat = null, on = null, asSession = null, subject, body, from, retryRequest = null }) {
      if (typeof to !== "string" || !/^(bot|orca_session_id):[A-Za-z0-9][A-Za-z0-9_-]*$/.test(to) || !["handoff", "question", "status"].includes(type)) return { accepted: false };
      if (typeof subject !== "string" || !subject || typeof body !== "string" || !body || body.length > 8000) return { accepted: false };
      // An explicit sender is required: without --from the CLI may infer an unrelated sender.
      if (typeof from !== "string" || !/^[a-z][a-z0-9-]{1,63}$/.test(from)) return { accepted: false };
      // A remote send (--on) needs a real chat identity to receive replies. A chat can't be named
      // with --from, only identified by its session env, so `asSession` (orca_session_id:<id>)
      // becomes ORCA_AGENT_SESSION_ID for this one call and --from is dropped.
      let sessionId = null;
      if (asSession !== null) {
        const m = typeof asSession === "string" && /^orca_session_id:([A-Za-z0-9][A-Za-z0-9_-]{0,199})$/.exec(asSession);
        if (!m || on === null) return { accepted: false };
        sessionId = m[1];
      }
      const args = ["orchestration", "send", ...(sessionId ? [] : ["--from", from]), "--to", to, "--type", type, "--subject", subject.slice(0, 200), "--body", body, "--full"];
      // `--on <environment>` sends through a paired remote Orca server (the flag is --on, not --environment).
      if (on !== null) {
        if (typeof on !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(on)) return { accepted: false };
        args.push("--on", on);
      }
      if (chat) args.push("--chat", chat);
      if (retryRequest) args.push("--retry-request", retryRequest);
      // Also run from cwd "/" without Orca's pane/session variables, so nothing else can bind the
      // call to a terminal or chat (an injected session id would rewrite --from).
      const r = await run(args, 30_000, { cwd: "/", env: { ...anonymousEnv(), ...(sessionId ? { ORCA_AGENT_SESSION_ID: sessionId } : {}) } });
      const m = r?.message ?? null;
      const messageId = [m?.id, r?.messageId, r?.id].find((x) => typeof x === "string" && x.startsWith("msg_")) ?? null;
      const requestId = [r?.mutation?.requestId, r?.requestId, r?.orchestrationRequestId, retryRequest].find((x) => typeof x === "string" && x) ?? null;
      return { accepted: true, verified: Boolean(messageId), messageId, requestId, recipient: m?.to_handle ?? to, fromHandle: m?.from_handle ?? from };
    },
    // 0.1.5 name, kept for callers: a bot address with seatlink as the sender.
    async sendBotMail({ botId, ...rest }) {
      return this.sendMail({ to: `bot:${botId}`, from: "mupot-seatlink", ...rest });
    },
    // Supervised workers (dispatches) on this machine, newest first. Read-only. Follows Orca's opaque
    // nextCursor for at most `maxPages` pages; `complete` is false when more pages remain unread.
    async listWorkers(limit = 100, maxPages = 10) {
      const workers = [];
      let cursor = null;
      for (let page = 0; page < maxPages; page++) {
        const r = await run(["orchestration", "worker-list", "--limit", String(limit), ...(cursor ? ["--cursor", cursor] : [])], 15_000, { cwd: "/", env: anonymousEnv() });
        if (Array.isArray(r?.workers)) workers.push(...r.workers);
        const next = r?.nextCursor;
        if (typeof next !== "string" || !next || next.length > 4096 || next === cursor) return { workers, complete: !next };
        cursor = next;
      }
      return { workers, complete: false };
    },
    // Title + spec of the task behind a dispatch (where the `mupot-task:<uuid>` markers live). Read-only.
    async workerTaskText(dispatchId) {
      const w = await run(["orchestration", "worker-show", "--dispatch", dispatchId], 15_000, { cwd: "/", env: anonymousEnv() });
      const runId = w?.runId, taskId = w?.taskId;
      if (!runId || !taskId) throw new Error("worker has no run/task yet"); // not final: caller retries
      const r = await run(["orchestration", "task-list", "--run", runId, "--full"], 15_000, { cwd: "/", env: anonymousEnv() });
      const t = (r?.tasks ?? []).find((x) => x.id === taskId);
      return t ? `${t.task_title ?? ""}\n${t.spec ?? ""}` : ""; // a successful read; "" = the task has no text
    },
    // The worker's own final report for a dispatch (its worker_done), as Orca stores it on the task's `result`:
    // { outcome, subject, body } or null when the task carries no report FROM THIS DISPATCH. Read-only, anonymous.
    // A failed read throws (the caller retries); only a successful read without such a report is null.
    // Dispatch-scoped: one Orca task can be dispatched again (a retry, a follow-up), and its `result` then holds the
    // latest dispatch's report. A report is returned only when it provably came from `dispatchId`: Orca's
    // worker-show for this dispatch names it and its agent terminal, the report's `reportedBy` / `completedBy` (each
    // one present, at least one) is that same terminal, and neither the task row (`dispatch_id`) nor the report
    // (`dispatchId`) names another dispatch. Anything missing or different is null, never a guess.
    async workerReport(dispatchId) {
      const w = await run(["orchestration", "worker-show", "--dispatch", dispatchId], 15_000, { cwd: "/", env: anonymousEnv() });
      const runId = w?.runId, taskId = w?.taskId;
      if (!runId || !taskId) throw new Error("worker has no run/task yet");
      if (typeof w.dispatchId === "string" && w.dispatchId !== dispatchId) return null;
      const terminal = typeof w.terminal === "string" && w.terminal ? w.terminal : null;
      if (!terminal) return null; // no agent terminal named for this dispatch: the report cannot be tied to it
      const r = await run(["orchestration", "task-list", "--run", runId, "--full"], 15_000, { cwd: "/", env: anonymousEnv() });
      const t = (r?.tasks ?? []).find((x) => x.id === taskId);
      // A task row that names its current dispatch must name this one (a later dispatch owns the task now).
      if (typeof t?.dispatch_id === "string" && t.dispatch_id && t.dispatch_id !== dispatchId) return null;
      let res = t?.result ?? null;
      if (typeof res === "string") {
        try {
          res = JSON.parse(res);
        } catch {
          return null;
        }
      }
      if (!res || typeof res !== "object" || res.provenance !== "worker_report") return null;
      if (typeof res.dispatchId === "string" && res.dispatchId && res.dispatchId !== dispatchId) return null;
      // Each of reportedBy / completedBy that is present must be this dispatch's terminal, and at least one must be.
      const by = [res.reportedBy, res.completedBy].filter((x) => x !== undefined && x !== null);
      if (!by.length || !by.every((x) => x === terminal)) return null;
      return {
        outcome: typeof res.outcome === "string" ? res.outcome : null,
        subject: typeof res.subject === "string" ? res.subject : "",
        body: typeof res.body === "string" ? res.body : "",
      };
    },
    async workerPrUrl(dispatchId, botId) {
      if (typeof botId !== "string" || !botId) return null;
      const d = await this.workerShow(dispatchId, { full: true });
      if (d?.dispatch?.id !== dispatchId || d?.worker?.dispatchId !== dispatchId) return null;
      const wid = d.worker.worktreeId;
      if (typeof wid !== "string" || !wid) return null;
      const wt = await this.showWorktree(wid.startsWith("id:") ? wid : `id:${wid}`);
      const repoId = wt?.worktree?.repoId;
      if (typeof repoId !== "string" || !repoId) return null;
      const repo = await run(["repo", "show", "--repo", `id:${repoId}`], 15_000, { cwd: "/", env: anonymousEnv() });
      const work = await this.listBotWork(botId);
      return dispatchPrUrl(work?.items, dispatchId, repo?.repo?.gitRemoteIdentity?.remoteUrl);
    },
    // Full or concise record for one supervised dispatch. Read-only, anonymous.
    async workerShow(dispatchId, { full = false } = {}) {
      if (typeof dispatchId !== "string" || !dispatchId) throw new Error("dispatchId required");
      const args = ["orchestration", "worker-show", "--dispatch", dispatchId, ...(full ? ["--full"] : [])];
      return run(args, 15_000, { cwd: "/", env: anonymousEnv() });
    },
    // Active/recent work started by one Orca bot. Read-only, anonymous.
    async listBotWork(botId) {
      if (typeof botId !== "string" || !botId) throw new Error("botId required");
      return run(["bot", "work", "list", "--bot", botId], 15_000, { cwd: "/", env: anonymousEnv() });
    },
    // Orca items owned by or linked to one Orca bot. Read-only, anonymous.
    async listBotItems(botId, { all = false, link = null, limit = null, cursor = null } = {}) {
      if (typeof botId !== "string" || !botId) throw new Error("botId required");
      const args = ["bot", "item", "list", "--bot", botId];
      if (all) args.push("--all");
      if (typeof link === "string" && link) args.push("--link", link);
      if (limit !== null && limit !== undefined) args.push("--limit", String(limit));
      if (typeof cursor === "string" && cursor) args.push("--cursor", cursor);
      return run(args, 15_000, { cwd: "/", env: anonymousEnv() });
    },
    // The chats of one Orca bot (read-only, anonymous, bounded). Used only to find a bot's Home chat.
    // Answers { chats: [{ id, home, homeOf }] } or { chats: null } when the answer is not a list. Only those
    // fields are kept, at once: chat titles and messages never leave this function, not even in an error.
    async botChats(bot, timeoutMs = 5_000) {
      if (typeof bot !== "string" || !bot) throw new Error("bot required");
      let r;
      try {
        r = await run(["bot", "chats", "--bot", bot], timeoutMs, { cwd: "/", env: anonymousEnv() });
      } catch (e) {
        throw plainError("orca bot chats failed", e);
      }
      const list = Array.isArray(r) ? r : Array.isArray(r?.chats) ? r.chats : null;
      return { chats: list ? list.map((c) => ({ id: c?.id, home: c?.home, homeOf: c?.homeOf })) : null };
    },
    // How much of each AI plan is used, from `orca account list`: { <provider>: { status, updatedAt,
    // session, weekly, fableWeekly, monthly, buckets } }, times in ms, each window { usedPercent, windowMinutes,
    // resetsAt } (a bucket also has its name). Only those fields are kept, at once: the account lists, mail
    // addresses, ids, plans, prices and error texts in the answer never leave this function, not even in an error.
    // Orca answers with what it read last; asking does not make it read a provider again.
    async accountRateLimits(timeoutMs = 15_000) {
      let r;
      try {
        r = await run(["account", "list"], timeoutMs, { cwd: "/", env: anonymousEnv() });
      } catch (e) {
        throw plainError("orca account list failed", e);
      }
      if (!isObject(r?.rateLimits)) throw plainError("orca account list has no rateLimits");
      const windowOf = (w) => (isObject(w) ? { usedPercent: w.usedPercent, windowMinutes: w.windowMinutes, resetsAt: w.resetsAt } : null);
      return Object.fromEntries(Object.entries(r.rateLimits).filter(([, p]) => isObject(p) && "status" in p).map(([k, p]) => [k, {
        status: p.status,
        updatedAt: p.updatedAt,
        session: windowOf(p.session),
        weekly: windowOf(p.weekly),
        fableWeekly: windowOf(p.fableWeekly),
        monthly: windowOf(p.monthly),
        buckets: Array.isArray(p.buckets) ? p.buckets.filter(isObject).map((b) => ({ name: b.name, ...windowOf(b) })) : [],
      }]));
    },
    // One chat session, as seen by `orca agent show <id> --json`:
    //   { orcaSessionId, kind, places: [{ orcaSessionId, agent, state, ..., title, lastAssistantMessage }] }
    // `state` (working | blocked | waiting | done) is per place, never at the top. Answers only
    // { orcaSessionId, places: [{ orcaSessionId, state }] } (places is null when the answer has none): the
    // conversation text in the answer never leaves this function, not even in an error.
    // Read-only, anonymous, bounded.
    async agentShow(sessionId, timeoutMs = 5_000) {
      if (typeof sessionId !== "string" || !sessionId) throw new Error("session id required");
      let r;
      try {
        r = await run(["agent", "show", sessionId], timeoutMs, { cwd: "/", env: anonymousEnv() });
      } catch (e) {
        throw plainError("orca agent show failed", e);
      }
      return {
        orcaSessionId: r?.orcaSessionId,
        places: Array.isArray(r?.places) ? r.places.map((p) => ({ orcaSessionId: p?.orcaSessionId, state: p?.state })) : null,
      };
    },
    // Did this chat receive the mail `messageId`? Reads `orca agent read` (read-only, anonymous,
    // bounded; it never starts an agent) and answers only true, false or null:
    //   true   one of the newest entries is a `message` of role `user` with a line that begins with Orca's own
    //          delivery line for this id: `[Reply: <command> orchestration reply --id <id> --body ` (or
    //          `--from <address> --body `, for a mail addressed to the chat itself). The id anywhere else does
    //          not count. If Orca marks a delivered mail with a field of its own, compare that field instead;
    //   false  the chat was read and no such entry is there;
    //   null   it could not be read: an id of another shape, an error, too late, too large, or an answer in a
    //          shape not known here (another chat, not a chat, no list, an entry that says too little).
    // The text of the conversation never leaves this function: not in the answer, not in an error, not kept.
    async chatGotMail(sessionId, messageId, { timeoutMs = 5_000, signal } = {}) {
      if (typeof sessionId !== "string" || !SESSION_ID.test(sessionId) || typeof messageId !== "string" || !MAIL_ID.test(messageId)) return null;
      try {
        const r = await run(["agent", "read", sessionId, "--limit", "20"], timeoutMs, { cwd: "/", env: anonymousEnv(), maxBuffer: CONVERSATION_BYTES, ...(signal ? { signal } : {}) });
        if (r?.orcaSessionId !== sessionId || r.kind !== "chat") return null;
        const delivery = new RegExp(`^\\[Reply: \\S+ orchestration reply --id ${messageId}(?: --from \\S+)? --body `); // the id has a checked shape
        const fromUser = (e) => e?.kind === "message" && e.role === "user" && typeof e.text === "string";
        const known = (e) => isObject(e) && typeof e.kind === "string" && (e.kind !== "message" || (typeof e.role === "string" && (e.role !== "user" || typeof e.text === "string")));
        // Every entry is checked before a match counts. With no list of entries `.every` throws: null below.
        if (!r.entries.every(known)) return null;
        return r.entries.some((e) => fromUser(e) && e.text.split("\n").some((l) => delivery.test(l)));
      } catch {
        return null; // the error text may quote the answer: it is dropped here
      }
    },
    // Worktree metadata including botOwner and workspaceLineage. Read-only, anonymous.
    async showWorktree(selector) {
      if (typeof selector !== "string" || !selector) throw new Error("worktree selector required");
      return run(["worktree", "show", "--worktree", selector], 15_000, { cwd: "/", env: anonymousEnv() });
    },
    async listTerminals(worktreeId) {
      const r = await run(["terminal", "list", ...(worktreeId ? ["--worktree", `id:${worktreeId}`] : [])]);
      return r.terminals || [];
    },
    async showTerminal(handle) {
      const r = await run(["terminal", "show", "--terminal", handle]);
      return r.terminal || r;
    },
    // Text + Enter as one agent prompt. --wait-submit observes the SAME request; it never resends.
    async sendPrompt(handle, text, waitSubmitSec = 15) {
      return run(
        ["terminal", "send", "--terminal", handle, "--text", text, "--enter", "--wait-submit", String(waitSubmitSec)],
        (waitSubmitSec + 20) * 1000,
      );
    },
    async readTail(handle, limit = 400) {
      const r = await run(["terminal", "read", "--terminal", handle, "--limit", String(limit)]);
      return (r.terminal || r).tail || [];
    },
    // One bounded probe, used only when a status event has not told us the agent's state yet.
    // Cursor (and other observation-unsupported harnesses) time out on `tui-idle`; fall back to
    // `worktree ps` pane state so headless seatlink can still synthesise `done` and unblock mail.
    async isIdle(handle, timeoutMs = 1500, { harness = null } = {}) {
      let waitError = null;
      try {
        const r = await run(
          ["terminal", "wait", "--terminal", handle, "--for", "tui-idle", "--timeout-ms", String(timeoutMs)],
          timeoutMs + 10_000,
        );
        if (r.wait?.satisfied === true) return true;
      } catch (e) {
        waitError = e;
      }
      // Fallback (folded in from the live local edit) for CURSOR only: Cursor's Orca provider cannot
      // observe tui-idle, so its pane state from `worktree ps` stands in. Every other harness
      // keeps the strict tui-idle answer (a stale hook "done" must not mean idle for them).
      if (harness !== FALLBACK_HARNESS) {
        if (waitError) throw waitError;
        return false;
      }
      // Only a pane that is FOUND decides the answer. If the wait errored and ps cannot place the
      // pane, the ORIGINAL error is rethrown so probe-classify still sees the real failure.
      try {
        const shown = await run(["terminal", "show", "--terminal", handle], FALLBACK_MS);
        const term = shown.terminal || shown;
        if (term?.tabId && term?.leafId) {
          const paneKey = `${term.tabId}:${term.leafId}`;
          const ps = await run(["worktree", "ps"], FALLBACK_MS);
          for (const w of ps.worktrees || []) {
            for (const a of w.agents || []) {
              if (a.paneKey === paneKey) return a.state === "done" || a.state === "idle";
            }
          }
        }
      } catch {
        // fall through
      }
      if (waitError) throw waitError;
      return false;
    },
    // READ-ONLY listing of orchestration mail addressed to a terminal. `inbox` marks nothing read
    // and acks nothing (unlike `check`), so it cannot take mail from a worker's own flow.
    // The CLI lists newest-first with no cursor; callers sort and keep their own cursor.
    async orchestrationInbox(handle, limit = 100) {
      const r = await run(["orchestration", "inbox", "--terminal", handle, "--limit", String(limit)]);
      return r.messages || [];
    },
    async createTerminal({ worktreeId, title, command }) {
      return run(["terminal", "create", "--worktree", `id:${worktreeId}`, "--title", title, "--command", command]);
    },
    async listWorktrees() {
      const r = await run(["worktree", "list"]);
      return r.worktrees || [];
    },
    async addRepo(repoPath) {
      return run(["repo", "add", "--path", repoPath]);
    },
    async worktreePs() {
      const r = await run(["worktree", "ps"]);
      return r.worktrees || [];
    },
  };
}
