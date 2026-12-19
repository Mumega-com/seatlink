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
import { whoamiByKey, publicXOf, WAIT_FIRST_MS, WAIT_MAX_MS } from "./host-identity.mjs";
import { approvalBotNames, makeApprovalReasonLog, requestApproval, waitingWordsFor } from "./approval-link.mjs";
import { MANAGED_BY, withGrantedSeats } from "./grant-seats.mjs";
import { desiredSeats } from "./grant-reload.mjs";

export const RESTART_CODE = 76;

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
        const bots = approvalBotNames({ seats: fleet.seats, listed });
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
  return { config: out.config, state: "approved", added: out.added, ambiguous: out.ambiguous, unmatched: out.unmatched, granted, botsListed: listed.ok };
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
  for (const a of res.unmatched) parts.push(`no Orca bot here is named "${a.name || a.slug}": create or rename it in Orca, then restart seatlink`);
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
 * Asks again while `stillWaiting`; calls onChange(res) once the served set would change, then stops.
 * Never throws; stops on signal. `reasonLog` (makeApprovalReasonLog) is shared with whoever logged
 * the first answer, so a refusal already logged is not logged again.
 */
export async function watchGrants({ config, host, current, fetchImpl, listBots, approvals, log, onChange, signal, sleep, firstMs = WAIT_FIRST_MS, maxMs = WAIT_MAX_MS, reasonLog = makeApprovalReasonLog(log) }) {
  let wait = firstMs;
  // What was last said. Worked out at the first check, not now: a link asked for in the background
  // (deferApproval) has been logged by then and sits on `current`.
  let said;
  let first = true;
  let res = current;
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
  }
}
