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
import { whoamiByKey, waitingWords, publicXOf, WAIT_FIRST_MS, WAIT_MAX_MS } from "./host-identity.mjs";
import { MANAGED_BY, withGrantedSeats } from "./grant-seats.mjs";

export const RESTART_CODE = 76;

const managedFleet = (config, host) => (config.fleets ?? []).find((f) => f.managed_by === MANAGED_BY && (!f.host || f.host === host)) ?? null;

/** Does this computer serve a fleet `seatlink init` manages? Without one, nothing here runs. */
export const hasManagedFleet = (config, host) => managedFleet(config, host) !== null;

/**
 * → { config, state, reason?, added, ambiguous, unmatched, granted }
 * state: "unmanaged" (no init fleet here: nothing to do), "no_key", "waiting" (not approved yet,
 * `reason`), "mismatch" (the config names another host: used as written), "approved".
 */
export async function resolveGrantedSeats({ config, host, fetchImpl = fetch, listBots }) {
  const none = { added: [], ambiguous: [], unmatched: [], granted: null };
  const fleet = managedFleet(config, host);
  if (!fleet) return { config, state: "unmanaged", ...none };
  const key = fleet.host_key_file ? loadHostKey(fleet.host_key_file) : null;
  if (!key || !config.mupot_tenant) return { config, state: "no_key", ...none };
  const api = config.mupot_api_url || "https://mupot.mumega.com";
  const r = await whoamiByKey({ api, tenant: config.mupot_tenant, key, fetchImpl });
  if (!r.ok) return { config, state: "waiting", reason: r.reason, retry: r.retry, code: publicXOf(key), ...none };
  if (fleet.host_agent_id && fleet.host_agent_id !== r.hostAgentId) return { config, state: "mismatch", ...none };
  const listed = await listBots();
  const granted = r.granted ?? [];
  const out = withGrantedSeats(config, { host, hostAgentId: r.hostAgentId, granted, bots: listed.ok ? listed.bots : [] });
  return { config: out.config, state: "approved", added: out.added, ambiguous: out.ambiguous, unmatched: out.unmatched, granted, botsListed: listed.ok };
}

/** One plain line per outcome, for the service log. */
export function describe(res) {
  if (res.state === "waiting") {
    const w = waitingWords(res.reason, res.code);
    return `${w.what} ${w.todo}`;
  }
  if (res.state === "mismatch") return "the host in your config is not the one mupot has for this computer's key; serving the config as written (run seatlink init to fix it)";
  if (res.state !== "approved") return null;
  const parts = [];
  if (!res.granted.length) parts.push("mupot has approved this computer. Waiting for your admin to approve your bots; checking again now and then until the first ones are approved");
  if (res.added.length) parts.push(`approved bots found by name: ${res.added.join(", ")}`);
  if (res.botsListed === false) parts.push("could not list Orca bots (is Orca running?); approved bots are matched once it is");
  for (const a of res.ambiguous) parts.push(a.labelMissing ? `mupot says "${a.agent.name || a.agent.slug}" runs as the Orca bot "${a.labelMissing}", but no bot here has that name: not woken; run seatlink init to choose` : `more than one Orca bot could be "${a.agent.name || a.agent.slug}" (${a.choices.map((b) => b.name).join(", ")}): run seatlink init to choose`);
  for (const a of res.unmatched) parts.push(`no Orca bot here is named "${a.name || a.slug}": create or rename it in Orca, then restart seatlink`);
  return parts.join("; ") || null;
}

/** Keep checking while this computer waits for approval, or for its first bot. */
export const stillWaiting = (res) => res.state === "waiting" ? res.retry !== false : res.state === "approved" && (res.granted.length === 0 || res.botsListed === false);

/** What the service would serve: changes here mean a restart is worth it. */
export const servedKey = (config, host) => {
  const f = managedFleet(config, host);
  return f ? JSON.stringify((f.seats ?? []).filter((s) => s.enabled !== false).map((s) => s.mupot_agent_id).sort()) : "";
};

/**
 * Asks again while `stillWaiting`; calls onChange(res) once the served set would change, then stops.
 * Never throws; stops on signal.
 */
export async function watchGrants({ config, host, current, fetchImpl, listBots, log, onChange, signal, sleep, firstMs = WAIT_FIRST_MS, maxMs = WAIT_MAX_MS }) {
  let wait = firstMs;
  let said = describe(current);
  let res = current;
  while (stillWaiting(res) && !signal?.aborted) {
    await sleep(wait, signal);
    if (signal?.aborted) return;
    wait = Math.min(wait * 2, maxMs);
    try {
      res = await resolveGrantedSeats({ config, host, fetchImpl, listBots });
    } catch {
      continue;
    }
    const line = describe(res);
    if (line && line !== said) log(line);
    said = line;
    if (servedKey(res.config, host) !== servedKey(current.config, host)) {
      await onChange(res);
      return;
    }
  }
}
