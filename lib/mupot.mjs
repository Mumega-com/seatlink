// Mupot side: the weld fence and the inbox SSE stream.
//
// The stream (`GET /api/inbox/stream`) is PEEK-ONLY — it never consumes. Consumption stays the
// seat's own `inbox_ack`. So this module is a notifier, never an inbox consumer, and cannot drain
// mail from anything else reading the same inbox.
//
// Legacy transport. The stream is push to US, but inside the Mupot Worker it is a server-side poll
// of D1 (default 1s) per open stream, so N seats cost N pollers. The fleet event channel
// (./channel.mjs) replaces it once Mupot ships notify-on-commit.
// The stream also carries message bodies. They are dropped here, at the boundary (toHint).

import fs from "node:fs";
import { toHint } from "./hints.mjs";

const warnedTokens = new Set();
// Never throws. A symlinked or group/world-accessible token file is refused with ONE warning
// (seat name only, no path contents, no token) and reads as "no token", so only that seat is skipped.
export function readToken(file, { seat, warn = (m) => console.error(m) } = {}) {
  if (!file) return "";
  // O_NOFOLLOW + fstat on the opened fd: no lstat/read TOCTOU, and a FIFO is refused before any read.
  // O_NONBLOCK keeps open() from hanging on a FIFO with no writer.
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
  } catch (e) {
    if (e?.code !== "ELOOP") return "";
    fd = null;
  }
  try {
    const st = fd === null ? null : fs.fstatSync(fd);
    const bad = !st ? "is a symlink" : !st.isFile() ? "is not a regular file" : process.platform !== "win32" && (st.mode & 0o077) !== 0 ? "is group/world accessible (chmod 600)" : null;
    if (bad) {
      const key = `${seat ?? ""}:${file}:${bad}`;
      if (!warnedTokens.has(key)) {
        warnedTokens.add(key);
        warn(`seatlink: token file for seat ${seat ?? "unknown"} ${bad}; refusing it, this seat is skipped`);
      }
      return "";
    }
    return fs.readFileSync(fd, "utf8").replace(/\r?\n/g, "").trim();
  } catch {
    return "";
  } finally {
    if (fd !== null) try { fs.closeSync(fd); } catch { /* ignore */ }
  }
}

function pickBoundAgentId(value) {
  if (!value || typeof value !== "object") return null;
  if (typeof value.bound_agent_id === "string") return value.bound_agent_id;
  if (value.structuredContent) {
    const nested = pickBoundAgentId(value.structuredContent);
    if (nested) return nested;
  }
  if (value.result && typeof value.result === "object") return pickBoundAgentId(value.result);
  if (Array.isArray(value.content)) {
    for (const item of value.content) {
      if (!item?.text) continue;
      try {
        const found = pickBoundAgentId(JSON.parse(item.text));
        if (found) return found;
      } catch {
        // not JSON text content; keep looking
      }
    }
  }
  return null;
}

// The weld fence, same contract as the Herdr seatlink `probeWeld`: the token must bind to the
// UUID the config says it does, or the seat gets no stream and no injection. Fails closed.
export async function probeWeld(spec, api, { fetchImpl = fetch, timeoutMs = 5000 } = {}) {
  if (spec.auth_mode !== "bearer") return { ok: false, reason: "bearer_disabled", bound: null };
  const token = readToken(spec.mupot_token_file, { seat: spec.seat });
  if (!token) return { ok: false, reason: "no_token", bound: null };
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetchImpl(`${api.replace(/\/$/, "")}/mcp`, {
      method: "POST",
      signal: ac.signal,
      redirect: "manual", // never carry a bearer through a redirect
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json, text/event-stream",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "boot_context", arguments: {} },
      }),
    });
    if (res.status === 401) return { ok: false, reason: "401", bound: null };
    if (!res.ok) return { ok: false, reason: `http_${res.status}`, bound: null };
    const text = await res.text();
    // Streamable HTTP may answer as JSON or as a single SSE `data:` frame.
    const json = text.trimStart().startsWith("{")
      ? JSON.parse(text)
      : JSON.parse(text.split("\n").find((l) => l.startsWith("data: "))?.slice(6) || "{}");
    const bound = pickBoundAgentId(json.result) || pickBoundAgentId(json);
    if (!bound) return { ok: false, reason: "malformed", bound: null };
    if (bound !== spec.mupot_agent_id) return { ok: false, reason: "weld_mismatch", bound };
    return { ok: true, reason: "ok", bound };
  } catch (e) {
    const timeout = e?.name === "AbortError";
    return { ok: false, reason: timeout ? "timeout" : "probe_failed", bound: null };
  } finally {
    clearTimeout(timer);
  }
}

// Parse SSE frames out of a growing buffer. Returns [events, rest]. Comment frames
// (`: ping`) and frames without a `data:` line are dropped.
export function parseSseFrames(buf) {
  const events = [];
  let sep;
  while ((sep = buf.indexOf("\n\n")) !== -1) {
    const frame = buf.slice(0, sep);
    buf = buf.slice(sep + 2);
    const data = frame
      .split("\n")
      .filter((l) => l.startsWith("data: "))
      .map((l) => l.slice(6))
      .join("\n");
    if (!data) continue;
    try {
      events.push(JSON.parse(data));
    } catch {
      // malformed frame; the server re-sends unread rows on reconnect
    }
  }
  return [events, buf];
}

export function messagesFromEvent(ev) {
  if (ev?.type === "initial") return ev.messages || [];
  if (ev?.type === "message" && ev.message) return [ev.message];
  return [];
}

// Reconnect policy. Every failure (401/403 included) is retried forever: stopping on a transient
// 401 burst can leave a consumer deaf for days while its token is still valid, so a refusal is
// never a reason to stop. Delay doubles from 1s to a 5 minute cap, with jitter so a
// whole fleet does not retry in lockstep. A long run of AUTH failures raises one ALERT and keeps
// retrying at the capped rate.
export const SSE_BACKOFF_BASE_MS = 1_000;
export const SSE_BACKOFF_MAX_MS = 300_000;
export const SSE_AUTH_ALERT_ATTEMPTS = 10;
export const SSE_AUTH_ALERT_MS = 30 * 60_000;
// A stream that closes sooner than this after a 200 is a failure for backoff purposes: a server that
// accepts and immediately hangs up must not cause a 0.5-1s reconnect loop.
export const SSE_MIN_STABLE_MS = 5_000;

export function backoffDelay(attempt, { base = SSE_BACKOFF_BASE_MS, max = SSE_BACKOFF_MAX_MS, random = Math.random } = {}) {
  const ceiling = Math.min(max, base * 2 ** Math.min(attempt, 30));
  return Math.round(ceiling * (0.5 + random() * 0.5)); // 50%..100% of the ceiling
}

// Release the socket of a refused/failed response instead of waiting for GC.
async function cancelBody(res) {
  try {
    await res?.body?.cancel?.();
  } catch {
    // best effort
  }
}

export const abortableSleep = (ms, signal) =>
  new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });

// One long-lived stream per seat. Reconnects whenever the connection drops or is refused - there
// is no timer that fires while the stream is healthy. Hooks (all optional, injectable for tests):
//   onState(state)  "open" | "closed" | "retry:<why>"   -> the seat's transport state
//   alert           { alert(key, text), clear(key) }     -> ALERT after sustained auth failure
//   sleep, random, now, policy overrides
export function openInboxStream({
  spec,
  api,
  getSince,
  onHints,
  log,
  signal,
  fetchImpl = fetch,
  onState = () => {},
  alert = null,
  sleep = abortableSleep,
  random = Math.random,
  now = Date.now,
  authAlertAttempts = SSE_AUTH_ALERT_ATTEMPTS,
  authAlertMs = SSE_AUTH_ALERT_MS,
  backoffMaxMs = SSE_BACKOFF_MAX_MS,
  minStableMs = SSE_MIN_STABLE_MS,
}) {
  if (spec.auth_mode !== "bearer") {
    log(`${spec.seat}: bearer transport disabled; configure OAuth or explicitly opt into deprecated auth_mode=bearer`);
    return Promise.resolve();
  }
  const authKey = `sse-auth:${spec.seat}`;
  let attempt = 0; // consecutive failures of any kind; drives the backoff
  let authFails = 0; // consecutive 401/403 responses
  let authSince = 0;
  // Read once, as before: the token was welded (probeWeld) at startup, and re-reading a replaced file
  // on reconnect would skip that fence. A rotated token needs a seatlink restart.
  const token = readToken(spec.mupot_token_file, { seat: spec.seat });
  const run = async () => {
    while (!signal.aborted) {
      let why = null; // set when this round failed to open a stream
      let openedAt = null; // set once a 200 stream is open
      try {
        const since = getSince();
        const url = `${api.replace(/\/$/, "")}/api/inbox/stream${since ? `?since=${since}` : ""}`;
        const res = await fetchImpl(url, {
          signal,
          redirect: "manual",
          headers: { Authorization: `Bearer ${token}`, Accept: "text/event-stream" },
        });
        if (res.status === 401 || res.status === 403) {
          authFails++;
          authSince ||= now();
          why = `HTTP ${res.status}`;
          await cancelBody(res);
        } else if (!res.ok) {
          authFails = 0; // a non-auth failure ends the consecutive-auth-refusal run
          authSince = 0;
          why = `HTTP ${res.status}`;
          await cancelBody(res);
        } else {
          log(`${spec.seat}: SSE open since=${since}`);
          openedAt = now();
          authFails = 0;
          authSince = 0;
          alert?.clear(authKey);
          onState("open");
          const reader = res.body.getReader();
          const dec = new TextDecoder();
          let buf = "";
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            let events;
            [events, buf] = parseSseFrames(buf + dec.decode(value, { stream: true }));
            for (const ev of events) {
              const hints = messagesFromEvent(ev).map(toHint).filter(Boolean);
              if (hints.length) onHints(hints);
            }
          }
          log(`${spec.seat}: SSE closed by server; reconnecting`);
        }
      } catch (e) {
        if (signal.aborted) return;
        why = e.message;
        if (openedAt === null) {
          authFails = 0; // network/other failure: the auth-refusal run (and its alert text) restarts
          authSince = 0;
        }
      }
      if (signal.aborted) return;
      if (openedAt !== null) {
        if (now() - openedAt >= minStableMs) {
          attempt = 0; // a stream that stayed up resets the backoff
          if (why === null) onState("closed");
        } else if (why === null) {
          why = `stream closed ${now() - openedAt}ms after open`;
        }
      }
      if (why !== null) {
        attempt++;
        if (authFails > 0 && (authFails >= authAlertAttempts || now() - authSince >= authAlertMs)) {
          const text = `seat ${spec.seat}: inbox stream refused ${authFails} times in a row (${Math.round((now() - authSince) / 60_000)} min, last ${why}) - token may be revoked, rotated (a rotated token needs a seatlink restart) or the pot is rejecting it; still retrying every ${Math.round(backoffMaxMs / 1000)}s`;
          if (alert) alert.alert(authKey, text);
          else log(`ALERT ${text}`);
        }
      }
      const delay = backoffDelay(why === null ? 0 : attempt - 1, { max: backoffMaxMs, random });
      if (why !== null) {
        log(`${spec.seat}: stream ${/^HTTP 40[13]$/.test(why) ? "refused" : "failed"} (${why}); retry in ${delay}ms (attempt ${attempt})`);
        onState(`retry:${why}`);
      }
      await sleep(delay, signal);
    }
  };
  return run();
}
