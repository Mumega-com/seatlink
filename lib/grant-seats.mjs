// Which local Orca bot is each agent mupot lets this computer wake? Nobody types an agent id.
//
// mupot's whoami (lib/host-identity.mjs) lists the agents this host is granted, ids and names only:
//   { agent_id, slug, name, runtime }   e.g. runtime "claude-code (Orca bot Juniper)"
// and `orca bot list --json` lists the bots on this computer. An agent maps to a bot by:
//   1. its runtime label naming the bot ("(Orca bot <name>)"), exactly; else
//   2. the bot's name equal to the agent's name or slug (ignoring case).
// One candidate: matched. More than one: ambiguous (init asks, by bot name; the service waits).
// None: unmatched (said in plain words). One bot never wakes two agents.

export const MANAGED_BY = "seatlink init";

export const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "bot";

/** "claude-code (Orca bot Juniper)" → "Juniper"; null when the label names no Orca bot. */
export function runtimeBotName(runtime) {
  const m = /\(Orca bot ([^()]{1,128})\)\s*$/.exec(String(runtime ?? ""));
  return m ? m[1].trim() || null : null;
}

// An explicit label that names a bot this computer does not have never falls through to another
// bot by name: `labelMissing` makes it a question (init) or a skip (the service).
function candidates(agent, bots) {
  const named = runtimeBotName(agent.runtime);
  if (named) {
    const exact = bots.filter((b) => b.name === named);
    if (exact.length) return exact;
    const loose = bots.filter((b) => b.name.toLowerCase() === named.toLowerCase());
    if (loose.length) return loose;
    return { labelMissing: named };
  }
  const name = String(agent.name ?? "").toLowerCase();
  const agentSlug = String(agent.slug ?? "").toLowerCase();
  return bots.filter((b) => (name && b.name.toLowerCase() === name) || (agentSlug && slug(b.name) === agentSlug));
}

/**
 * granted: [{ agent_id, slug, name, runtime }]; bots: [{ id, name, agent, paused }] (listBots).
 * keep: Map agent_id → bot id chosen earlier (an earlier init); kept while that bot still exists.
 * → { matched: [{ agent, bot }], ambiguous: [{ agent, choices: [bot], labelMissing? }], unmatched: [agent] }
 * labelMissing: the bot name the agent's runtime label gives, when no local bot has it.
 */
export function matchGrants(granted, bots, { keep = new Map() } = {}) {
  const matched = [];
  const ambiguous = [];
  const unmatched = [];
  for (const agent of granted) {
    const kept = keep.has(agent.agent_id) ? bots.find((b) => b.id === keep.get(agent.agent_id)) : null;
    const c = kept ? [kept] : candidates(agent, bots);
    if (c.labelMissing) {
      ambiguous.push({ agent, choices: bots, labelMissing: c.labelMissing });
      continue;
    }
    if (c.length === 1) matched.push({ agent, bot: c[0] });
    else if (c.length > 1) ambiguous.push({ agent, choices: c });
    else unmatched.push(agent);
  }
  // One bot, one agent: a bot claimed twice is ambiguous for both.
  const count = new Map();
  for (const m of matched) count.set(m.bot.id, (count.get(m.bot.id) ?? 0) + 1);
  const twice = matched.filter((m) => count.get(m.bot.id) > 1);
  for (const m of twice) ambiguous.push({ agent: m.agent, choices: bots });
  return { matched: matched.filter((m) => count.get(m.bot.id) === 1), ambiguous, unmatched };
}

/** A seat entry for one bot, named uniquely against `taken` (seat names already in the file). */
export function seatFor({ name, bot_id, harness, agent_id }, taken, host) {
  const base = slug(name);
  let seat = base;
  for (let n = 2; taken.has(seat); n++) seat = n === 2 ? `${base}-${slug(host)}` : `${base}-${slug(host)}-${n - 1}`;
  taken.add(seat);
  return { seat, harness, mupot_agent_id: agent_id, delivery_kind: "bot", bot_id, bot_name: name, bot_mail_type: "handoff", inbox_mode: "attached", enabled: true };
}

/** Orca bot ids already used by a seat of any fleet on this computer (enabled seats of other fleets,
 *  every seat of the init fleet). */
export function reservedBotIds(config, host, { exceptManaged = false } = {}) {
  const ids = new Set();
  for (const f of config?.fleets ?? []) {
    if (f.host && f.host !== host) continue;
    const managed = f.managed_by === MANAGED_BY;
    if (managed && exceptManaged) continue;
    for (const s of f.seats ?? []) if (s.bot_id && (managed || s.enabled !== false)) ids.add(s.bot_id);
  }
  return ids;
}

/**
 * The service's view (in memory only; the config file is never rewritten): the init-managed fleet
 * for `host` gains the host id it lacks and a seat for every newly granted agent that maps to exactly
 * one free local bot. Seats already in the config are kept as they are.
 * → { config, added: [bot name], ambiguous, unmatched, managed: bool }
 */
export function withGrantedSeats(config, { host, hostAgentId, granted, bots }) {
  const idx = (config.fleets ?? []).findIndex((f) => f.managed_by === MANAGED_BY && (!f.host || f.host === host));
  if (idx < 0) return { config, added: [], ambiguous: [], unmatched: [], managed: false };
  const fleet = config.fleets[idx];
  const allSeats = config.fleets.flatMap((f) => f.seats ?? []);
  const servedAgents = new Set(allSeats.filter((s) => s.enabled !== false).map((s) => s.mupot_agent_id));
  // A bot already in any fleet on this computer (managed or hand-made) is never given a second agent.
  const usedBots = reservedBotIds(config, host);
  const fresh = (granted ?? []).filter((a) => !servedAgents.has(a.agent_id));
  const free = (bots ?? []).filter((b) => !usedBots.has(b.id));
  const { matched, ambiguous, unmatched } = matchGrants(fresh, free);
  const taken = new Set(allSeats.map((s) => s.seat));
  const added = matched.map(({ agent, bot }) => seatFor({ name: bot.name, bot_id: bot.id, harness: bot.agent, agent_id: agent.agent_id }, taken, host));
  const next = { ...fleet, ...(fleet.host_agent_id || !hostAgentId ? {} : { host_agent_id: hostAgentId }), seats: [...(fleet.seats ?? []), ...added] };
  const fleets = config.fleets.slice();
  fleets[idx] = next;
  return { config: { ...config, fleets }, added: added.map((s) => s.bot_name), ambiguous, unmatched, managed: true };
}
