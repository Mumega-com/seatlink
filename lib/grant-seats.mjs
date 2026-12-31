// Which local Orca bot is each agent mupot lets this computer wake? Nobody types an agent id.
//
// mupot's whoami (lib/host-identity.mjs) lists the agents this host is granted, ids and names only:
//   { agent_id, slug, name, runtime }   e.g. runtime "claude-code (Orca bot Juniper)"
// and `orca bot list --json` lists the bots on this computer. An agent maps to a bot by:
//   1. its runtime label naming the bot ("(Orca bot <name>)"), exactly; else
//   2. the bot's name equal to the agent's name or slug (ignoring case).
// One candidate: matched. More than one: ambiguous (init asks, by bot name; the service waits).
// None: unmatched (said in plain words). One bot never wakes two agents.

import { ORCA_BOT_ID_RE, orcaBotIdOf } from "./host-identity.mjs";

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
 * granted: [{ agent_id, slug, name, runtime, orca_bot_id? }]; bots: [{ id, name, agent, paused }] (listBots).
 * keep: Map agent_id → bot id chosen earlier (an earlier init); used ONLY for legacy unbound grants
 * (agent.orca_bot_id == null). When agent.orca_bot_id is non-null, matching is strictly by
 * bot.id === agent.orca_bot_id (never falling back to keep/runtime/name/slug).
 * → { matched: [{ agent, bot }], ambiguous: [{ agent, choices: [bot], labelMissing? }], unmatched: [agent] }
 * labelMissing: the bot name the agent's runtime label gives, when no local bot has it.
 */
export function matchGrants(granted, bots, { keep = new Map() } = {}) {
  const matchedBound = [];
  const matchedLegacy = [];
  const ambiguous = [];
  const unmatched = [];
  for (const agent of granted) {
    if (agent.orca_bot_id_invalid === true || agent.orca_bot_id != null) {
      if (agent.orca_bot_id_invalid === true || typeof agent.orca_bot_id !== "string" || !ORCA_BOT_ID_RE.test(agent.orca_bot_id)) {
        unmatched.push(agent);
        continue;
      }
      const exact = bots.filter((b) => b.id === agent.orca_bot_id);
      if (exact.length === 1) matchedBound.push({ agent, bot: exact[0] });
      else if (exact.length > 1) ambiguous.push({ agent, choices: exact });
      else unmatched.push(agent);
      continue;
    }
    const kept = keep.has(agent.agent_id) ? bots.find((b) => b.id === keep.get(agent.agent_id)) : null;
    const c = kept ? [kept] : candidates(agent, bots);
    if (c.labelMissing) {
      ambiguous.push({ agent, choices: bots, labelMissing: c.labelMissing });
      continue;
    }
    if (c.length === 1) matchedLegacy.push({ agent, bot: c[0] });
    else if (c.length > 1) ambiguous.push({ agent, choices: c });
    else unmatched.push(agent);
  }
  // Authoritative bound matches first: if two bound agents claim the same bot, fail closed with an
  // explicit boundConflict carrying ONLY the conflicting bound bot (never offering unrelated local bots).
  const boundCount = new Map();
  for (const m of matchedBound) boundCount.set(m.bot.id, (boundCount.get(m.bot.id) ?? 0) + 1);
  const keptBound = [];
  const claimedByBound = new Set();
  for (const m of matchedBound) {
    claimedByBound.add(m.bot.id);
    if (boundCount.get(m.bot.id) > 1) ambiguous.push({ agent: m.agent, choices: [m.bot], boundConflict: m.bot.id });
    else keptBound.push(m);
  }
  // Legacy unbound matches never take a bot already claimed by an authoritative orca_bot_id binding,
  // and one bot never wakes two legacy agents.
  const legacyCount = new Map();
  for (const m of matchedLegacy) {
    if (claimedByBound.has(m.bot.id)) continue;
    legacyCount.set(m.bot.id, (legacyCount.get(m.bot.id) ?? 0) + 1);
  }
  const freeForLegacy = bots.filter((b) => !claimedByBound.has(b.id));
  const keptLegacy = [];
  for (const m of matchedLegacy) {
    if (claimedByBound.has(m.bot.id) || legacyCount.get(m.bot.id) > 1) ambiguous.push({ agent: m.agent, choices: freeForLegacy });
    else keptLegacy.push(m);
  }
  return { matched: [...keptBound, ...keptLegacy], ambiguous, unmatched };
}

/** A seat entry for one bot, named uniquely against `taken` (seat names already in the file). */
export function seatFor({ name, bot_id, harness, agent_id }, taken, host) {
  const base = slug(name);
  let seat = base;
  for (let n = 2; taken.has(seat); n++) seat = n === 2 ? `${base}-${slug(host)}` : `${base}-${slug(host)}-${n - 1}`;
  taken.add(seat);
  return { seat, harness, mupot_agent_id: agent_id, delivery_kind: "bot", bot_id, bot_name: name, bot_mail_type: "handoff", inbox_mode: "attached", enabled: true };
}

// The name a seat's bot goes by: `bot_name`, or the seat label. The config check asks for neither.
const seatBotName = (s) => (typeof s.bot_name === "string" && s.bot_name.trim() ? s.bot_name : String(s.seat ?? ""));
const lower = (id) => (typeof id === "string" ? id.toLowerCase() : "");
const onThisHost = (config, host) => (config?.fleets ?? []).filter((f) => !f.host || f.host === host);
const ownFleet = (config, host) => onThisHost(config, host).find((f) => f.managed_by === MANAGED_BY) ?? null;

// Who holds a bot and an agent: the fleet seatlink manages, and a hand-made fleet that really wakes
// (mode live). A hand-made fleet that only watches holds neither.
export const holds = (fleet) => fleet.managed_by === MANAGED_BY || fleet.mode === "live";

/** A fleet whose mupot this computer's commands must not move: made by hand, or of another computer. */
export const sharesPot = (fleet, host) => fleet.managed_by !== MANAGED_BY || Boolean(fleet.host && fleet.host !== host);

// The seats of the person's own waking fleets on this computer that are on.
const handSeats = (config, host) => onThisHost(config, host).filter((f) => f.managed_by !== MANAGED_BY && holds(f)).flatMap((f) => (f.seats || []).filter((s) => s.enabled !== false));

// "Do not wake this bot": switched off in the fleet seatlink manages, with no seat on for it there. A
// switched-off seat in a hand-made fleet says only that that fleet does not wake the bot.
export function switchedOffBotIds(config, host) {
  const seats = onThisHost(config, host).filter((f) => f.managed_by === MANAGED_BY).flatMap((f) => f.seats || []);
  const on = new Set(seats.filter((s) => s?.enabled !== false).map((s) => s.bot_id));
  return new Set(seats.filter((s) => s?.enabled === false && s.bot_id && !on.has(s.bot_id)).map((s) => s.bot_id));
}

/**
 * The config with this computer's managed fleet under its name of today. A computer that was renamed
 * is told by the host id mupot has for its key; a fleet of another computer is left alone.
 */
export function adoptRenamed(config, { host, hostAgentId }) {
  if (!config || !hostAgentId || ownFleet(config, host)) return config;
  const old = (config.fleets ?? []).find((f) => f.managed_by === MANAGED_BY && lower(f.host_agent_id) === lower(hostAgentId));
  return old ? { ...config, fleets: config.fleets.map((f) => (f === old ? { ...f, host } : f)) } : config;
}

/**
 * The seats of the managed fleet that are on and still stand: what worked before a command works
 * after it. A seat goes only when mupot stopped its agent or no longer grants it (`granted` null:
 * mupot sent no list, so nothing is known to be gone), when its bot is gone from Orca's list
 * (`bots`, which must have been read), when a person switched this seat off, or gave the bot or the
 * agent to a fleet of their own that wakes (mode live). How cleanly the grant matches does not matter.
 */
export function keptSeats(config, { host, granted, stopped, bots }) {
  const grantedIds = Array.isArray(granted) ? new Set(granted.map((g) => lower(g.agent_id))) : null;
  const stoppedIds = new Set((stopped ?? []).map((s) => lower(s.agent_id)));
  const listed = new Set(bots.map((b) => b.id));
  const byHand = handSeats(config, host);
  const handBots = new Set(byHand.map((s) => s.bot_id).filter(Boolean));
  const handAgents = new Set(byHand.map((s) => lower(s.mupot_agent_id)));
  return (ownFleet(config, host)?.seats || []).filter((s) => {
    const agent = lower(s.mupot_agent_id);
    if (s.enabled === false || !agent || stoppedIds.has(agent) || handAgents.has(agent)) return false;
    if (grantedIds && !grantedIds.has(agent)) return false;
    return !s.bot_id || (listed.has(s.bot_id) && !handBots.has(s.bot_id));
  });
}

/**
 * What is left to match once the kept seats are set aside. `unclear`: the kept seats mupot's grants
 * no longer point to cleanly (named, never removed). `explained`: an agent whose only fit is a bot
 * already kept or switched off, so nothing needs to be said about it.
 */
export function aroundKept(kept, { granted, bots, off = new Set() }) {
  const agents = new Set(kept.map((k) => lower(k.agent_id)));
  const taken = new Set([...kept.map((k) => k.bot_id).filter(Boolean), ...off]);
  const keep = new Map(kept.map((k) => [lower(k.agent_id), k.bot_id]));
  const clean = Array.isArray(granted) ? matchGrants(granted, bots, { keep }).matched : null;
  const unclear = kept.filter((k) => clean && k.bot_id && !clean.some((m) => lower(m.agent.agent_id) === lower(k.agent_id) && m.bot.id === k.bot_id));
  const explained = (agent) => {
    const one = matchGrants([agent], bots);
    const fits = [...one.matched.map((m) => m.bot), ...one.ambiguous.filter((a) => !a.labelMissing).flatMap((a) => a.choices)];
    return fits.length > 0 && fits.every((b) => taken.has(b.id));
  };
  return { granted: (granted ?? []).filter((a) => !agents.has(lower(a.agent_id))), bots: bots.filter((b) => !taken.has(b.id)), unclear, explained };
}

export const keptAsItWas = (name) => `Kept ${name} as it was: what mupot grants does not lead to this bot alone. Nothing was removed.`;

/**
 * The bots whose agent a person stopped, remembered in the managed fleet (`stopped_seats`): mupot
 * names a stopped agent by id only, so without this nothing knows the bot once its seat is gone.
 */
export function stoppedSeats(config, { host, granted, stopped }) {
  const fleet = ownFleet(config, host);
  const grantedIds = new Set((granted ?? []).map((g) => lower(g.agent_id)));
  const stoppedIds = new Set((stopped ?? []).map((s) => lower(s.agent_id)));
  const out = new Map();
  for (const s of fleet?.stopped_seats || []) out.set(lower(s.agent_id), s);
  for (const s of fleet?.seats || []) {
    if (s.bot_id && stoppedIds.has(lower(s.mupot_agent_id))) out.set(lower(s.mupot_agent_id), { agent_id: s.mupot_agent_id, bot_id: s.bot_id, bot_name: s.bot_name });
  }
  return [...out].filter(([agent]) => !grantedIds.has(agent)).map(([, s]) => s);
}

// For a command that has just left these out: the local bots whose seat was stopped, one line each.
export function leftOutStopped(config, { host, granted, stopped, bots, served }) {
  const stoppedAgents = new Set((stopped ?? []).map((s) => lower(s.agent_id)));
  const byHand = handSeats(config, host).filter((s) => !stoppedAgents.has(lower(s.mupot_agent_id))).map((s) => s.bot_id);
  const on = new Set([...served.map((b) => b.bot_id), ...byHand, ...switchedOffBotIds(config, host)]);
  const names = new Map(bots.filter((b) => !b.paused).map((b) => [b.id, b.name]));
  return stoppedSeats(config, { host, granted, stopped })
    .filter((s) => names.has(s.bot_id) && !on.has(s.bot_id))
    .map((s) => `Not woken: ${names.get(s.bot_id)}. Its agent was stopped in mupot; you can allow it again on that agent's page in mupot.`);
}

// The line for bots a command leaves out because a person switched them off.
export function switchedOffLine(config, { host, bots }) {
  const off = switchedOffBotIds(config, host);
  const byHand = new Set(handSeats(config, host).map((s) => s.bot_id));
  const names = bots.filter((b) => off.has(b.id) && !byHand.has(b.id)).map((b) => b.name);
  return names.length ? `Switched off in your config, so not woken: ${names.join(", ")}.` : null;
}

export function stoppedSeatBotIds(config, { host, granted }) {
  return new Set(stoppedSeats(config, { host, granted }).map((s) => s.bot_id).filter(Boolean));
}

/** Live seats of this computer the channel has not answered for yet (`states`: agent id → transport). */
export function unansweredSeats(config, { host, states }) {
  const answered = /^(open|removed|refused:|weld:)/;
  return onThisHost(config, host)
    .filter((f) => f.mode === "live")
    .flatMap((f) => f.seats || [])
    .filter((s) => s.enabled !== false && states.has(s.mupot_agent_id) && !answered.test(states.get(s.mupot_agent_id)));
}

/**
 * The seats in the config that are not woken yet: mupot says this computer may not wake their agent
 * (`refused`, the agents it answered not_granted for) and does not list it as granted or stopped.
 * Only seats that are on, in a fleet that wakes, of the computer identity seatlink manages; not a
 * bot that is switched off, or that another seat has a granted or otherwise refused agent for.
 */
export function unwokenSeats(config, { host, granted, stopped, refused }) {
  const own = ownFleet(config, host);
  if (!own || !Array.isArray(granted)) return [];
  const sameComputer = (f) => f === own || (own.host_agent_id && lower(f.host_agent_id) === lower(own.host_agent_id)) || Boolean(own.host_key_file && f.host_key_file === own.host_key_file);
  const listed = new Set([...granted, ...(stopped ?? [])].map((a) => lower(a.agent_id)));
  const no = new Set([...refused].map(lower));
  const off = switchedOffBotIds(config, host);
  const waits = (s) => Boolean(s.bot_id && s.mupot_agent_id) && !off.has(s.bot_id) && !listed.has(lower(s.mupot_agent_id)) && no.has(lower(s.mupot_agent_id));
  const seats = onThisHost(config, host).filter((f) => f.mode === "live").flatMap((f) => (f.seats || []).filter((s) => s.enabled !== false).map((s) => ({ s, mine: sameComputer(f) })));
  const taken = new Set(seats.filter(({ s, mine }) => !mine || !waits(s)).map(({ s }) => s.bot_id));
  // A bot a granted agent claims is that agent's: by its Orca id, or by name when mupot gives no id
  // and the agent has no seat here that says which bot it is.
  const seated = new Set(seats.map(({ s }) => lower(s.mupot_agent_id)));
  for (const g of granted) {
    const id = orcaBotIdOf(g);
    if (id) taken.add(id);
    else if (!seated.has(lower(g.agent_id))) {
      for (const { s } of seats) if (matchGrants([g], [{ id: s.bot_id, name: seatBotName(s) }]).matched.length) taken.add(s.bot_id);
    }
  }
  return seats.filter(({ s }) => !taken.has(s.bot_id)).map(({ s }) => s);
}

/** Orca bot ids already held on this computer: every seat of the init fleet, and the seats that are on
 *  in a hand-made fleet that wakes. */
export function reservedBotIds(config, host, { exceptManaged = false } = {}) {
  const ids = new Set();
  for (const f of config?.fleets ?? []) {
    if (f.host && f.host !== host) continue;
    const managed = f.managed_by === MANAGED_BY;
    if ((managed && exceptManaged) || !holds(f)) continue;
    for (const s of f.seats || []) if (s.bot_id && (managed || s.enabled !== false)) ids.add(s.bot_id);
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
  const allSeats = config.fleets.flatMap((f) => f.seats || []);
  // Served means served here: a fleet of another computer in the same file wakes nobody on this one.
  const servedAgents = new Set(onThisHost(config, host).filter(holds).flatMap((f) => f.seats || []).filter((s) => s.enabled !== false).map((s) => s.mupot_agent_id));
  // A bot held on this computer (managed or hand-made) is never given a second agent.
  const usedBots = reservedBotIds(config, host);
  const fresh = (granted ?? []).filter((a) => !servedAgents.has(a.agent_id));
  const free = (bots ?? []).filter((b) => !usedBots.has(b.id));
  const { matched, ambiguous, unmatched } = matchGrants(fresh, free);
  const taken = new Set(allSeats.map((s) => s.seat));
  const added = matched.map(({ agent, bot }) => seatFor({ name: bot.name, bot_id: bot.id, harness: bot.agent, agent_id: agent.agent_id }, taken, host));
  const next = { ...fleet, ...(fleet.host_agent_id || !hostAgentId ? {} : { host_agent_id: hostAgentId }), seats: [...(fleet.seats || []), ...added] };
  const fleets = config.fleets.slice();
  fleets[idx] = next;
  // An agent whose bot is here and switched off is not "a bot that is not here".
  const off = switchedOffBotIds(config, host);
  const offBots = (bots ?? []).filter((b) => off.has(b.id));
  return { config: { ...config, fleets }, added: added.map((s) => s.bot_name), ambiguous, unmatched: unmatched.filter((a) => !matchGrants([a], offBots).matched.length), managed: true };
}
