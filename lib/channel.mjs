// Fleet event channel: ONE WebSocket per host identity, multiplexing every seat it serves.
// Client half of the Mupot seat-events channel (Mupot src/agents/seat-events.ts). Until that is
// deployed and REALTIME_SEAT_EVENTS=1, the ticket
// route answers 404 (or a sign-in redirect) and this transport stops with
// `refused:channel_unavailable`, loudly and without retrying.
//
// Auth is the host's signed fleet identity, never a seat bearer. The host signs
//   seat-events-ticket:v1 \n tenant \n host_agent_id \n sorted,agents \n ts \n nonce
// with its Ed25519 key (the one registered in Mupot agent_keys) and POSTs it to
// /api/fleet/events/ticket. Mupot answers with ONE short-lived, single-use ticket scoped to the
// agents an admin explicitly granted to this host (seat_event_grants); the rest come back in
// `refused`. No Authorization header is ever sent, and requests never follow a redirect.
//
// Connect: wss://<pot>/api/fleet/events?ticket=<ticket>   (required since mupot#1593; never logged)
// Frames (JSON text):
//   client -> hello      {type, v, ticket, since: {agent: seq}}   within 15 s of connect, <= 4096 bytes
//   server -> ready      {type, protocol, host, subscriptions: [{agent, ok, reason?}]}
//   server -> backlog    {type, agent, unread, complete, hints: [...]}   catch-up from D1 above `since`
//   server -> hint       {type, agent, hint}                             one committed row
//   server -> revoked    {type, agent, reason}                           grant revoked / moved / host disabled
//   server -> superseded {type, agent, reason}                           a newer socket of this host took it
//   server -> error      {type, reason}                                  e.g. ticket_invalid (then closed)
// Hints carry routing metadata only. A body in a frame is a protocol violation, and toHint drops it.
//
// Timers: reconnect backoff after a close (1s -> 60s), and ONE keepalive interval per channel
// (never per seat; `keepaliveMs`, 0 disables). The ping is answered by the Durable Object's
// auto-response without waking it or touching D1. It is a connection-liveness check, not work
// polling: without it a half-open socket leaves every seat on this host silently deaf.

import crypto from "node:crypto";
import fs from "node:fs";
import { toHint } from "./hints.mjs";
import { userAgent } from "./user-agent.mjs";

export const CHANNEL_PROTOCOL = 1;
export const TICKET_SIG_DOMAIN = "seat-events-ticket:v1";
export const DEFAULT_KEEPALIVE_MS = 60_000;
const MAX_BACKOFF_MS = 60_000;
// Server caps (Mupot src/agents/seat-events.ts): agents per ticket, and bytes per client frame.
export const MAX_AGENTS_PER_CHANNEL = 64;
export const MAX_FRAME_BYTES = 4096;

// Server close codes. 4401 bad/used ticket, 4408 no hello before the auth deadline, 4400 protocol
// abuse: each means "this socket's ticket is spent", so the next connect mints a fresh one.
// 4409 means no subscription survived `ready`; those agents were already refused individually.
export const CLOSE_REASONS = { 4400: "protocol_abuse", 4401: "ticket_invalid", 4408: "auth_timeout", 4409: "no_subscriptions" };

// Server diagnostic text is untrusted and may echo credential-bearing input. Persist only
// protocol codes we recognize, never an arbitrary reason, error body or connect URL.
const SERVER_REASONS = new Set([
  "ticket_invalid", "ticket_expired", "grant_revoked", "host_key_revoked", "host_inactive",
  "agent_inactive", "not_granted", "superseded", "fenced", "invalid_hello", "bad_request",
  "protocol_abuse", "auth_timeout", "unauthorized", "revoked", "held_by_other_host", "refused",
]);
const serverReason = (value) => SERVER_REASONS.has(value) ? value : "unspecified";

// Since mupot#1593 the upgrade must carry the ticket as `?ticket=` (the route refuses a bare
// upgrade with 401 before the Durable Object is reached); the hello frame carries it again and is
// where it is actually redeemed. The URL holds a secret for up to 60 s: never log it.
export function channelUrl(api, ticket) {
  const base = `${api.replace(/\/$/, "").replace(/^http/, "ws")}/api/fleet/events`;
  return ticket ? `${base}?ticket=${encodeURIComponent(ticket)}` : base;
}

// Byte-identical to Mupot's canonicalTicketMessage: agents de-duplicated and sorted.
export function canonicalTicketMessage({ tenant, host_agent_id, agents, ts, nonce }) {
  const list = [...new Set(agents)].sort().join(",");
  return Buffer.from([TICKET_SIG_DOMAIN, tenant, host_agent_id, list, String(ts), nonce].join("\n"));
}

// The host's Ed25519 private key as a JWK file (mode 600, never inside a repo). Returns null
// rather than throwing so a missing key is a visible refusal, not a crash.
export function loadHostKey(file) {
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const st = fs.fstatSync(fd);
    if (!st.isFile() || (st.mode & 0o077) !== 0 || (process.getuid && st.uid !== process.getuid())) return null;
    const jwk = JSON.parse(fs.readFileSync(fd, "utf8"));
    if (jwk?.kty !== "OKP" || jwk?.crv !== "Ed25519" || !jwk?.d) return null;
    return crypto.createPrivateKey({ key: jwk, format: "jwk" });
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

export async function mintHostTicket({ api, tenant, hostAgentId, key, agents, fetchImpl = fetch, nowSec = () => Math.floor(Date.now() / 1000) }) {
  const ts = nowSec();
  const nonce = crypto.randomBytes(24).toString("base64url");
  const sig = crypto.sign(null, canonicalTicketMessage({ tenant, host_agent_id: hostAgentId, agents, ts, nonce }), key).toString("base64url");
  let res;
  try {
    res = await fetchImpl(`${api.replace(/\/$/, "")}/api/fleet/events/ticket`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "User-Agent": userAgent() },
      body: JSON.stringify({ host_agent_id: hostAgentId, agents, ts, nonce, sig }),
      redirect: "manual",
    });
  } catch {
    return { ok: false, reason: "ticket_transport_error", retry: true };
  }
  // A Mupot without the route answers 404, or redirects unknown paths to a sign-in page
  // (seen live: 302 -> accounts.google.com). Either way the channel does not exist here.
  const html = !String(res.headers?.get?.("content-type") ?? "application/json").includes("json");
  if (res.status === 404 || (res.status >= 300 && res.status < 400) || res.type === "opaqueredirect" || (res.ok && html)) {
    return { ok: false, reason: "channel_unavailable" };
  }
  if (res.status === 401) return { ok: false, reason: "host_key_refused" };
  if (res.status === 403) return { ok: false, reason: "not_granted" };
  if (res.status === 400) return { ok: false, reason: "bad_request" };
  if (res.status === 409) return { ok: false, reason: "replay", retry: true }; // fresh nonce next time
  if (!res.ok) return { ok: false, reason: `ticket_http_${res.status}`, retry: true };
  let body;
  try {
    body = await res.json();
  } catch {
    return { ok: false, reason: "ticket_malformed" };
  }
  if (typeof body?.ticket !== "string" || !body.ticket || !Array.isArray(body.agents)) return { ok: false, reason: "ticket_malformed" };
  const asked = new Set(agents);
  return {
    ok: true,
    ticket: body.ticket,
    agents: body.agents.filter((a) => asked.has(a)), // never adopt an agent we did not ask for
    refused: Array.isArray(body.refused) ? body.refused.filter((r) => asked.has(r?.agent)).map((r) => ({ agent: r.agent, reason: serverReason(r.reason) })) : [],
  };
}

export function parseFrame(data) {
  if (typeof data !== "string" || !data.startsWith("{")) return null;
  try {
    const f = JSON.parse(data);
    return f && typeof f === "object" && typeof f.type === "string" ? f : null;
  } catch {
    return null;
  }
}

// seats: [{ agent, spec, since: () => number }]
// identity: { tenant, hostAgentId, key }   (key: a KeyObject from loadHostKey)
// Callbacks: onHints(agent, hints), onBacklog(agent, {unread, complete}), onState(agent, state).
// control (optional, grant_reload): an object this function fills in with
//   control.drop(agent)  this channel stops routing the agent's frames at once and never asks for it
//                        again on a reconnect. The socket itself stays open for every other agent (the
//                        protocol has no unsubscribe frame: mupot moves the agent when another socket of
//                        this host subscribes it, or drops it on revoke). With no agent left, the socket
//                        is closed and the channel stops.
//   control.agents()     the agents this channel still serves (not dropped, not refused for good).
//   control.running()    false once the channel has stopped for good.
// A socket must stay open this long before the reconnect backoff resets to 1s.
export const CHANNEL_MIN_STABLE_MS = 30_000;

export function openFleetChannel({
  api,
  identity,
  seats,
  onHints,
  onBacklog = () => {},
  onState,
  log,
  signal,
  fetchImpl = fetch,
  WebSocketImpl = globalThis.WebSocket,
  keepaliveMs = DEFAULT_KEEPALIVE_MS,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  nowSec,
  now = Date.now,
  minStableMs = CHANNEL_MIN_STABLE_MS,
  control = null,
}) {
  const bySeatAgent = new Map(seats.map((s) => [s.agent, s]));
  const dead = new Set(); // agents refused for good this process lifetime (not granted, revoked, superseded)
  const dropped = new Set(); // agents taken off this channel by a grant reload (control.drop)
  let warnedBody = false;
  let backoff = 1000;
  let lastOpenAt = null;
  let liveSocket = null; // the socket of the current connection, while it is open
  let liveActive = null; // that connection's subscribed agents
  let running = true;
  if (control) {
    control.agents = () => [...bySeatAgent.keys()].filter((a) => !dead.has(a));
    control.running = () => running;
    control.drop = (agent) => {
      if (!bySeatAgent.has(agent)) return false;
      bySeatAgent.delete(agent);
      dead.delete(agent);
      dropped.add(agent);
      liveActive?.delete(agent);
      if (![...bySeatAgent.keys()].some((a) => !dead.has(a)) && liveSocket) {
        try {
          liveSocket.close(1000, "no seats left");
        } catch {
          // already closing
        }
      }
      return true;
    };
  }

  const refuse = (agent, reason) => {
    dead.add(agent);
    onState(agent, `refused:${reason}`);
  };
  const refuseAll = (reason) => {
    for (const a of bySeatAgent.keys()) if (!dead.has(a)) refuse(a, reason);
  };

  if (!identity?.tenant || !identity?.hostAgentId || !identity?.key) {
    refuseAll("host_identity_missing");
    log("fleet channel: no host identity (mupot_tenant, host_agent_id, host_key_file) — not connecting");
    running = false;
    return Promise.resolve();
  }

  const connectOnce = async () => {
    let want = [...bySeatAgent.keys()].filter((a) => !dead.has(a));
    if (want.length > MAX_AGENTS_PER_CHANNEL) {
      for (const a of want.slice(MAX_AGENTS_PER_CHANNEL)) refuse(a, "over_channel_cap");
      log(`fleet channel: ${want.length} seats exceed the ${MAX_AGENTS_PER_CHANNEL}-agent ticket cap — extra seats refused, use another host identity`);
      want = want.slice(0, MAX_AGENTS_PER_CHANNEL);
    }
    if (!want.length) return "stop";
    const t = await mintHostTicket({ api, tenant: identity.tenant, hostAgentId: identity.hostAgentId, key: identity.key, agents: want, fetchImpl, nowSec });
    // Stopped while the ticket was out: open nothing (an abort listener added now would never fire,
    // and the socket and its keepalive timer would outlive the service).
    if (signal?.aborted) return "abort";
    if (!t.ok) {
      if (t.reason === "channel_unavailable") {
        refuseAll("channel_unavailable");
        log("fleet channel: Mupot has no /api/fleet/events/ticket (404 or redirect) — channel unavailable, not retrying");
        return "stop";
      }
      if (t.retry) {
        for (const a of want) if (bySeatAgent.has(a)) onState(a, `closed:${t.reason}`); // not one dropped meanwhile
        return t.reason;
      }
      refuseAll(t.reason);
      log(`fleet channel: ticket refused (${t.reason}) — not retrying`);
      return "stop";
    }
    for (const r of t.refused) {
      if (!bySeatAgent.has(r.agent)) continue; // dropped while the ticket was out: not this channel's to report
      refuse(r.agent, r.reason || "not_granted");
      log(`fleet channel: ${bySeatAgent.get(r.agent)?.spec?.seat ?? r.agent} not granted to host ${identity.hostAgentId} — no hints for it`);
    }
    for (const a of want) if (!t.agents.includes(a) && !dead.has(a) && bySeatAgent.has(a)) refuse(a, "not_granted");
    // An agent dropped (control.drop) while the ticket was being minted is not subscribed.
    const subscribe = t.agents.filter((a) => bySeatAgent.has(a));
    if (!subscribe.length) return "stop";
    const since = Object.fromEntries(subscribe.map((a) => [a, bySeatAgent.get(a).since()]));

    const active = new Set();
    const pending = new Set(subscribe);
    const hello = JSON.stringify({ type: "hello", v: CHANNEL_PROTOCOL, ticket: t.ticket, since });
    if (Buffer.byteLength(hello) > MAX_FRAME_BYTES) {
      refuseAll("hello_too_large");
      log("fleet channel: hello frame exceeds the server's 4096-byte cap — not connecting");
      return "stop";
    }
    const ws = new WebSocketImpl(channelUrl(api, t.ticket));
    liveSocket = ws;
    liveActive = active;
    let pingTimer = null;
    let awaitingPong = false;

    const closed = new Promise((resolve) => {
      let finished = false;
      const done = (why) => {
        if (finished) return;
        finished = true;
        if (liveSocket === ws) {
          liveSocket = null;
          liveActive = null;
        }
        if (pingTimer) clearInterval(pingTimer);
        for (const a of active) onState(a, "closed");
        resolve(why);
      };
      ws.addEventListener("close", (ev) => done(CLOSE_REASONS[ev?.code] ? `closed_${CLOSE_REASONS[ev.code]}` : "close"));
      ws.addEventListener("error", () => {
        try {
          ws.close();
        } catch {
          // already closing
        }
        done("error");
      });
      signal?.addEventListener("abort", () => {
        try {
          ws.close(1000, "plugin stopping");
        } catch {
          // already closing
        }
        done("abort");
      }, { once: true });
    });

    ws.addEventListener("open", () => {
      lastOpenAt = now(); // backoff resets only after the socket proves stable (see run)
      ws.send(hello);
      if (keepaliveMs > 0) {
        pingTimer = setInterval(() => {
          if (awaitingPong) {
            log("fleet channel: keepalive unanswered — closing half-open socket");
            try {
              ws.close(4000, "keepalive");
            } catch {
              // already closing
            }
            return;
          }
          awaitingPong = true;
          ws.send("ping");
        }, keepaliveMs);
      }
    });

    const hintsFor = (agent, raw) => {
      const list = (Array.isArray(raw) ? raw : [raw]).filter(Boolean);
      if (!warnedBody && list.some((h) => "body" in h)) {
        warnedBody = true;
        log("fleet channel: PROTOCOL VIOLATION — server sent a message body in a hint; dropped");
      }
      return list.map(toHint).filter(Boolean);
    };

    ws.addEventListener("message", (ev) => {
      if (ev.data === "pong") {
        awaitingPong = false;
        return;
      }
      const f = parseFrame(ev.data);
      if (!f) return;
      if (f.type === "error") {
        // ticket_invalid (expired in flight, or already used): the server closes; the reconnect
        // mints a fresh one. Anything else is logged and handled the same way.
        log(`fleet channel: server error ${serverReason(f.reason)}`);
        return;
      }
      if (f.type === "ready") {
        for (const r of f.subscriptions || []) {
          if (!pending.has(r.agent)) continue; // an agent we never asked for
          pending.delete(r.agent);
          if (dropped.has(r.agent)) continue; // taken off this channel while the ticket was out
          if (r.ok) {
            active.add(r.agent);
            onState(r.agent, "open");
          } else refuse(r.agent, serverReason(r.reason));
        }
        return;
      }
      // Every other frame is about one agent, and must be one this socket subscribed.
      if (!active.has(f.agent)) {
        // A dropped agent's frames (its hints until mupot moves it, then `superseded`) end here quietly.
        if (f.agent && !dropped.has(f.agent)) log("fleet channel: dropped frame for unsubscribed agent");
        return;
      }
      if (f.type === "hint") onHints(f.agent, hintsFor(f.agent, f.hint));
      else if (f.type === "backlog") {
        onBacklog(f.agent, { unread: Number(f.unread ?? 0), complete: f.complete !== false });
        const hints = hintsFor(f.agent, f.hints);
        if (hints.length) onHints(f.agent, hints);
      } else if (f.type === "revoked" || f.type === "superseded") {
        active.delete(f.agent);
        refuse(f.agent, `${f.type}:${serverReason(f.reason)}`);
        log(`fleet channel: ${f.type} for ${f.agent} (${serverReason(f.reason)}) — no more hints for it`);
      }
    });

    return closed;
  };

  const run = async () => {
    try {
      await loop();
    } finally {
      running = false;
    }
  };
  const loop = async () => {
    while (!signal?.aborted) {
      let outcome;
      lastOpenAt = null;
      try {
        outcome = await connectOnce();
      } catch {
        // WebSocket implementations may put the connect URL (including its ticket) in an
        // exception. Never persist upstream exception text at this credential boundary.
        log("fleet channel: connection failed");
        outcome = "error";
      }
      if (outcome === "stop" || outcome === "abort" || signal?.aborted) return;
      // A server that accepts the socket then closes at once (4401/4400) must not reset the backoff.
      if (lastOpenAt !== null && now() - lastOpenAt >= minStableMs) backoff = 1000;
      log(`fleet channel: ${outcome}; reconnect in ${backoff}ms`);
      await sleep(backoff);
      backoff = Math.min(backoff * 2, MAX_BACKOFF_MS);
    }
  };
  return run();
}
