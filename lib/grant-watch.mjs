// The background service's half of "nobody types an id": before it starts, it asks mupot which
// agents this computer may wake (lib/host-identity.mjs) and adds a seat, in memory, for each one that
// maps to exactly one free local Orca bot (lib/grant-seats.mjs). The config file is never rewritten.
//
// While it waits (computer not approved yet, or approved with no bot granted yet), it asks again
// quietly: after a minute, doubling to every 10 minutes. When the answer would serve new bots, it
// says so and asks to be restarted (exit RESTART_CODE; the systemd unit and the LaunchAgent restart
// a non-zero exit), so the new seats start the normal way. Only the fleet `seatlink init` manages is
// ever changed; a hand-made config is served exactly as written.

import { loadHostKey } from "./channel.mjs";
import { ORCA_BOT_ID_RE, orcaBotIdOf, whoamiByKey, publicXOf, WAIT_FIRST_MS, WAIT_MAX_MS } from "./host-identity.mjs";
import { approvalBotSpecs, approvalName, makeApprovalReasonLog, requestApproval, waitingWordsFor } from "./approval-link.mjs";
import { MANAGED_BY, withGrantedSeats } from "./grant-seats.mjs";
import { desiredSeats } from "./grant-reload.mjs";

export const RESTART_CODE = 76;
export const DISCOVERY_INTERVAL_MS = 5 * 60_000;

const managedFleet = (config, host) => (config.fleets ?? []).find((f) => f.managed_by === MANAGED_BY && (!f.host || f.host === host)) ?? null;

/** Does this computer serve a fleet `seatlink init` manages? Without one, nothing here runs. */
export const hasManagedFleet = (config, host) => managedFleet(config, host) !== null;

/**
 * → { config, state, reason?, added, ambiguous, unmatched, granted }
 * state: "unmanaged" (no init fleet here: nothing to do), "no_key", "waiting" (not approved yet,
 * `reason`; `approval` is the approval-link answer while the key is not enrolled, lib/approval-link.mjs),
 * "mismatch" (the config names another host: used as written), "approved".
 * `approvals` (optional, createApprovalCache) keeps the open link between checks, so a loop asks
 * the approval door again only after the link expired. With `deferApproval` the door is asked in
 * the background: the result has `approval: null` at once and `approvalPending`, a promise of the
 * answer (never rejects), so a caller that must start serving does not wait for it.
 */
export async function resolveGrantedSeats({ config, host, fetchImpl = fetch, listBots, approvals = null, deferApproval = false, explicit = false }) {
  const none = { added: [], ambiguous: [], unmatched: [], granted: null };
  const fleet = managedFleet(config, host);
  if (!fleet) return { config, state: "unmanaged", ...none };
  const key = fleet.host_key_file ? loadHostKey(fleet.host_key_file) : null;
  if (!key || !config.mupot_tenant) return { config, state: "no_key", ...none };
  const api = config.mupot_api_url || "https://mupot.mumega.com";
  const r = await whoamiByKey({ api, tenant: config.mupot_tenant, key, fetchImpl });
  if (!r.ok) {
    // Not enrolled yet: ask for an approval link, for this computer and the bots it is set up to
    // serve (lib/approval-link.mjs approvalBotNames). Orca unreadable: nothing is sent.
    const askDoor = async () => {
      try {
        // Orca unreadable (listBots throws or says not ok): approvalBotNames is null and nothing is
        // sent; the answer says so (no_bot_list), so the log can too.
        const listed = await listBots().catch(() => ({ ok: false }));
        const bots = approvalBotSpecs({ seats: fleet.seats, listed });
        const ask = { api, tenant: config.mupot_tenant, key, computer: host, bots, fetchImpl };
        return await (approvals ? approvals.ask(ask) : requestApproval(ask));
      } catch {
        return null;
      }
    };
    const wait = { config, state: "waiting", reason: r.reason, retry: r.retry, code: publicXOf(key), keyFile: fleet.host_key_file, ...none };
    if (r.reason !== "not_enrolled") return { ...wait, approval: null };
    return deferApproval ? { ...wait, approval: null, approvalPending: askDoor() } : { ...wait, approval: await askDoor() };
  }
  if (fleet.host_agent_id && fleet.host_agent_id !== r.hostAgentId) return { config, state: "mismatch", ...none };
  const listed = await listBots();
  const granted = r.granted ?? [];
  if (explicit) return explicitSeats({ config, host, fleet, r, listed });
  const out = withGrantedSeats(config, { host, hostAgentId: r.hostAgentId, granted, bots: listed.ok ? listed.bots : [] });
  return { config: out.config, state: "approved", added: out.added, ambiguous: out.ambiguous, unmatched: out.unmatched, granted: r.granted, stopped: r.stopped ?? null, bots: listed, hostAgentId: r.hostAgentId, botsListed: listed.ok };
}

// grant_reload (lib/grant-reload.mjs): the init fleet serves exactly the granted agents that have an
// explicit bot (a seat in the file, or orca_bot_id from mupot). Never a bot found by name.
function explicitSeats({ config, host, fleet, r, listed }) {
  const otherServed = new Set();
  const otherBots = new Set();
  for (const f of config.fleets ?? []) {
    if (f === fleet || (f.host && f.host !== host)) continue;
    for (const s of f.seats ?? []) {
      if (s?.enabled === false) continue;
      if (s?.mupot_agent_id) otherServed.add(s.mupot_agent_id);
      if (s?.bot_id) otherBots.add(s.bot_id);
    }
  }
  const d = desiredSeats({ fileConfig: config, host, granted: r.granted, stopped: r.stopped ?? null, bots: listed, otherServed, otherBots });
  const fileAgents = new Set((fleet.seats ?? []).map((s) => s?.mupot_agent_id));
  const seats = d.known ? [...d.desired.values(), ...(fleet.seats ?? []).filter((s) => s?.enabled === false)] : fleet.seats ?? [];
  const next = { ...fleet, ...(fleet.host_agent_id ? {} : { host_agent_id: r.hostAgentId }), seats };
  const fleets = config.fleets.map((f) => (f === fleet ? next : f));
  return {
    config: { ...config, fleets },
    state: "approved",
    explicit: true,
    added: [...d.desired.values()].filter((s) => !fileAgents.has(s.mupot_agent_id)).map((s) => s.bot_name ?? s.seat),
    ambiguous: [],
    unmatched: [],
    unmapped: d.unmapped,
    conflicts: d.conflicts,
    granted: r.granted, // null (an older pot sent no list) stays null: "no answer" is never "nothing granted"
    stopped: r.stopped ?? null,
    bots: listed,
    hostAgentId: r.hostAgentId,
    botsListed: listed.ok,
  };
}

/** One plain line per outcome, for the service log. */
export function describe(res) {
  if (res.state === "waiting") {
    // describe() is for the service log, which never holds the admin code (null): doctor shows it.
    const w = waitingWordsFor(res.reason, null, res.approval, { service: true, keyFile: res.keyFile });
    return `${w.what} ${w.todo}`;
  }
  if (res.state === "mismatch") return "the host in your config is not the one mupot has for this computer's key; serving the config as written (run seatlink init to fix it)";
  if (res.state !== "approved") return null;
  const parts = [];
  if (Array.isArray(res.granted) && !res.granted.length) parts.push("mupot has approved this computer. Waiting for your admin to approve your bots; checking again now and then until the first ones are approved");
  if (res.added.length) parts.push(res.explicit ? `approved bots mapped by mupot to this computer's Orca bots: ${res.added.join(", ")}` : `approved bots found by name: ${res.added.join(", ")}`);
  for (const a of res.unmapped ?? []) parts.push(`mupot granted "${a.name || a.slug || a.agent_id}" to this computer but did not say which Orca bot it is, so it is not woken (seatlink never picks a bot by name; run seatlink init to choose it)`);
  if (res.botsListed === false) parts.push("could not list Orca bots (is Orca running?); approved bots are matched once it is");
  for (const a of res.ambiguous) parts.push(a.labelMissing ? `mupot says "${a.agent.name || a.agent.slug}" runs as the Orca bot "${a.labelMissing}", but no bot here has that name: not woken; run seatlink init to choose` : `more than one Orca bot could be "${a.agent.name || a.agent.slug}" (${a.choices.map((b) => b.name).join(", ")}): run seatlink init to choose`);
  for (const a of res.unmatched) {
    parts.push(
      a.orca_bot_id_invalid
        ? `mupot sent an invalid Orca bot id for "${a.name || a.slug}": not woken; ask your admin to re-approve`
        : a.orca_bot_id
          ? `no Orca bot here has id "${a.orca_bot_id}" for "${a.name || a.slug}": restore it in Orca or re-approve`
          : `no Orca bot here is named "${a.name || a.slug}": create or rename it in Orca, then restart seatlink`,
    );
  }
  return parts.join("; ") || null;
}

/** Keep checking while this computer waits for approval, or for its first bot. */
export const stillWaiting = (res) => res.state === "waiting" ? res.retry !== false : res.state === "approved" && (res.granted?.length === 0 || res.botsListed === false);

/** What the service would serve: changes here mean a restart is worth it. */
export const servedKey = (config, host) => {
  const f = managedFleet(config, host);
  return f ? JSON.stringify((f.seats ?? []).filter((s) => s.enabled !== false).map((s) => s.mupot_agent_id).sort()) : "";
};

/**
 * Local Orca bots that are ungranted, non-paused, non-stopped, and not already served/disabled on
 * this host. Checks `whoami.stopped` by `orca_bot_id` FIRST (plus `agent_id` via configured seats)
 * so renaming a stopped local bot never re-opens an `add_bots` approval request.
 * Returns null when Orca cannot be listed.
 */
export function discoverableBots({ config, host, bots, granted = [], stopped = [] }) {
  if (bots?.ok !== true || !Array.isArray(bots.bots)) return null;
  const stoppedBotIds = new Set();
  const stoppedAgentIds = new Set();
  for (const s of stopped ?? []) {
    const botId = orcaBotIdOf(s);
    if (botId) stoppedBotIds.add(botId);
    if (typeof s?.agent_id === "string" && s.agent_id) stoppedAgentIds.add(s.agent_id.toLowerCase());
  }
  const grantedBotIds = new Set();
  const grantedAgentIds = new Set();
  for (const g of granted ?? []) {
    const botId = orcaBotIdOf(g);
    if (botId) grantedBotIds.add(botId);
    if (typeof g?.agent_id === "string" && g.agent_id) grantedAgentIds.add(g.agent_id.toLowerCase());
  }
  const excludedConfigBots = new Set();
  for (const f of config?.fleets ?? []) {
    if (f.host && f.host !== host) continue;
    const managed = f.managed_by === MANAGED_BY;
    for (const s of f.seats ?? []) {
      if (!s?.bot_id) continue;
      const aid = typeof s.mupot_agent_id === "string" ? s.mupot_agent_id.toLowerCase() : "";
      if (managed || s.enabled !== false || (aid && (stoppedAgentIds.has(aid) || grantedAgentIds.has(aid)))) {
        excludedConfigBots.add(s.bot_id);
      }
    }
  }
  const out = [];
  const seen = new Set();
  for (const b of bots.bots) {
    if (!b || typeof b.id !== "string" || !ORCA_BOT_ID_RE.test(b.id) || seen.has(b.id)) continue;
    seen.add(b.id);
    if (b.paused === true) continue;
    if (!approvalName(b.name)) continue;
    if (stoppedBotIds.has(b.id)) continue;
    if (grantedBotIds.has(b.id)) continue;
    if (excludedConfigBots.has(b.id)) continue;
    out.push(b);
  }
  out.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return out;
}

const botIdSetKey = (bots) => JSON.stringify(bots.map((b) => b.id).sort());

/**
 * Phase 1: while `stillWaiting`, asks whoami with exponential backoff and calls `onChange(res)`
 * once the served set changes. When the host is already enrolled with zero grants, local bot
 * discovery runs alongside the first-grant wait so newly created local bots trigger an `add_bots`
 * approval request and reconcile once approved.
 * Phase 2: once approved with a grant list, switches to continuous local bot discovery — polling
 * local `listBots()` every `discoveryMs` (default 5m) with ZERO network calls while idle and
 * unchanged. When a new ungranted, non-paused, non-stopped local bot appears (delta), opens a v2
 * `add_bots` request and polls `resolveGrantedSeats` on the grant poll interval (`firstMs..maxMs`)
 * until the requested bot(s) are granted (invoking `onChange`), stopped/cleared, or the request
 * expires, then returns to idle 5m local discovery.
 * Never throws; stops on `signal`.
 */
export async function watchGrants({
  config,
  host,
  current,
  fetchImpl = fetch,
  listBots,
  approvals,
  log,
  onChange,
  onDiscovery = null,
  signal,
  sleep,
  now = Date.now,
  firstMs = WAIT_FIRST_MS,
  maxMs = WAIT_MAX_MS,
  discoveryMs = DISCOVERY_INTERVAL_MS,
  reasonLog = makeApprovalReasonLog(log),
}) {
  let wait = firstMs;
  // What was last said. Worked out at the first check, not now: a link asked for in the background
  // (deferApproval) has been logged by then and sits on `current`.
  let said;
  let first = true;
  let res = current;
  const fleet = managedFleet(config, host);
  const api = config.mupot_api_url || "https://mupot.mumega.com";
  const hostKey = () => (fleet?.host_key_file ? loadHostKey(fleet.host_key_file) : null);

  let lastDiscoveryKey = null;
  const initBaseline = (snapshot) => {
    if (lastDiscoveryKey !== null) return;
    if (snapshot?.state !== "approved" || !Array.isArray(snapshot.granted)) return;
    const base = discoverableBots({ config: snapshot.config, host, bots: snapshot.bots, granted: snapshot.granted, stopped: snapshot.stopped ?? [] });
    lastDiscoveryKey = base ? botIdSetKey(base) : "[]";
  };
  initBaseline(res);

  let pendingApproval = null; // { botIds: Set<string>, expiresAt: number } | null

  const discoverDelta = async (snapshot, listed) => {
    const key = hostKey();
    if (!key || !config.mupot_tenant) return { opened: false };
    const found = discoverableBots({ config: snapshot.config, host, bots: listed, granted: snapshot.granted, stopped: snapshot.stopped ?? [] });
    if (!found) return { opened: false };
    const nextKey = botIdSetKey(found);
    if (nextKey === lastDiscoveryKey) return { opened: false };
    if (!found.length) {
      lastDiscoveryKey = nextKey;
      pendingApproval = null;
      return { opened: false };
    }
    const askBots = found.map((b) => ({ name: b.name, agent_id: null, orca_bot_id: b.id }));
    const ask = { api, tenant: config.mupot_tenant, key, computer: host, bots: askBots, fetchImpl };
    let answer = null;
    try {
      answer = await (approvals ? approvals.ask(ask) : requestApproval(ask));
    } catch {
      answer = null;
    }
    if (answer?.ok) {
      lastDiscoveryKey = nextKey;
      pendingApproval = {
        botIds: new Set(found.map((b) => b.id)),
        expiresAt: Number.isFinite(answer.expiresAt) ? answer.expiresAt : now() + 24 * 60 * 60_000,
      };
      const names = answer.sent?.bots?.length ? answer.sent.bots : found.map((b) => b.name);
      log(`new Orca bot${names.length === 1 ? "" : "s"} found (${names.join(", ")}): open this link to approve (Code: ${answer.code})\n${answer.url}`);
      if (onDiscovery) await onDiscovery(answer, found);
      return { opened: true, answer, found };
    }
    if (answer) {
      reasonLog(answer);
      if (answer.retry === false) lastDiscoveryKey = nextKey;
      if (onDiscovery) await onDiscovery(answer, found);
    }
    return { opened: false, answer, found };
  };

  while (stillWaiting(res) && !signal?.aborted) {
    await sleep(wait, signal);
    if (signal?.aborted) return;
    wait = Math.min(wait * 2, maxMs);
    try {
      res = await resolveGrantedSeats({ config, host, fetchImpl, listBots, approvals });
    } catch {
      continue;
    }
    // One line when the reason there is no link changes (the same refusal on every retry is not repeated).
    if (res.state === "waiting" && res.reason === "not_enrolled") reasonLog(res.approval);
    const line = describe(res);
    const before = first ? describe(current) : said;
    first = false;
    if (line && line !== before) log(line);
    said = line;
    if (servedKey(res.config, host) !== servedKey(current.config, host)) {
      await onChange(res);
      return;
    }
    // Enrolled host with zero grants: run local discovery alongside first-grant wait so newly
    // created local bots trigger add_bots and reconcile once approved.
    if (res.state === "approved" && Array.isArray(res.granted) && res.granted.length === 0 && res.botsListed !== false) {
      if (lastDiscoveryKey === null) initBaseline(res);
      const d = await discoverDelta(res, res.bots);
      if (d.opened) wait = firstMs;
    }
  }

  if (signal?.aborted || res?.state !== "approved" || !Array.isArray(res.granted)) return;
  if (!hostKey() || !config.mupot_tenant) return;
  initBaseline(res);

  let reconcileWait = firstMs;
  while (!signal?.aborted) {
    if (pendingApproval && now() >= pendingApproval.expiresAt) pendingApproval = null;

    if (pendingApproval) {
      // An add_bots approval is outstanding: reconcile via resolveGrantedSeats on the grant poll
      // interval until the requested bot(s) are granted, stopped/cleared, or the request expires.
      await sleep(reconcileWait, signal);
      if (signal?.aborted) return;
      reconcileWait = Math.min(reconcileWait * 2, maxMs);
      let next;
      try {
        next = await resolveGrantedSeats({ config, host, fetchImpl, listBots, approvals });
      } catch {
        continue;
      }
      if (next?.state !== "approved" || !Array.isArray(next.granted)) continue;
      res = next;
      if (servedKey(res.config, host) !== servedKey(current.config, host)) {
        await onChange(res);
        return;
      }
      const remaining = discoverableBots({ config: res.config, host, bots: res.bots, granted: res.granted, stopped: res.stopped ?? [] });
      if (remaining) {
        const stillPending = remaining.filter((b) => pendingApproval.botIds.has(b.id));
        if (!stillPending.length) {
          pendingApproval = null;
          if (!remaining.length) {
            lastDiscoveryKey = "[]";
          } else {
            const d = await discoverDelta(res, res.bots);
            if (d.opened) reconcileWait = firstMs;
          }
        } else if (botIdSetKey(remaining) !== lastDiscoveryKey) {
          const d = await discoverDelta(res, res.bots);
          if (d.opened) reconcileWait = firstMs;
        }
      }
      if (pendingApproval && now() >= pendingApproval.expiresAt) pendingApproval = null;
      continue;
    }

    // Idle steady-state: poll local Orca bots every 5m with ZERO network calls while unchanged.
    await sleep(discoveryMs, signal);
    if (signal?.aborted) return;
    let listed;
    try {
      listed = await listBots();
    } catch {
      continue;
    }
    const d = await discoverDelta(res, listed);
    if (d.opened) reconcileWait = firstMs;
  }
}
