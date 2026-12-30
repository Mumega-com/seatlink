// grant_reload (off unless the config says "grant_reload": true): the background service picks up a
// newly granted agent, and drops a revoked one, while it runs. No restart, no hand-edited fleet.
//
// WHAT IT READS. The same signed whoami the service already asks at start (lib/host-identity.mjs,
// mupot POST /api/fleet/events/whoami): the host's live grants, and (connect-and-wake design §5.3)
// the agents a person stopped. No new request, no new permission, nothing written to mupot. The only
// other request is the existing approval door, asked for local bots that are not woken yet, once per
// change of that set (connect-and-wake §5.2).
//
// WHICH BOT. An agent is served only through an explicit mapping to one Orca bot, never a guess:
//   1. a seat of the `seatlink init` fleet in the config file (mupot_agent_id + bot_id): the computer's
//      owner chose it, in `seatlink init` or by hand; else
//   2. `orca_bot_id` on the agent's grant in the whoami answer: the Orca bot id this computer named for
//      that agent, approved by the person who approved the grant. Today's mupot does not send it yet:
//      REFERENCE.md "grant_reload" says exactly what mupot must return.
// A name, a slug or the runtime label "(Orca bot NAME)" is a display name, not an address: none of
// them maps an agent here. An agent with no explicit mapping is not woken, and the log says so once.
//
// SAFETY. The plan is worked out each time from what the service serves right now (service.reloadSeats,
// lib/service.mjs), so a reload that fails half way is finished by the next one. Additions open one new
// socket for the new agents and never touch an existing subscription; an agent already served anywhere
// is never served twice; one bot never wakes two agents. The config file is never written.

import { MANAGED_BY, seatFor, stoppedSeatBotIds, switchedOffBotIds, holds, unwokenSeats } from "./grant-seats.mjs";
import { orcaBotIdOf, WAIT_FIRST_MS, WAIT_MAX_MS } from "./host-identity.mjs";
import { approvalBots, approvalNote } from "./approval-link.mjs";

export const GRANT_RELOAD_KEY = "grant_reload";

/** The feature flag: top-level `"grant_reload": true` in fleets.json. Off: 0.2.6 behaviour exactly. */
export const grantReloadEnabled = (config) => config?.[GRANT_RELOAD_KEY] === true;

const managedFleetOf = (config, host) => (config?.fleets ?? []).find((f) => f.managed_by === MANAGED_BY && (!f.host || f.host === host)) ?? null;

// Transport states after which mupot no longer sends this agent's hints on that socket, though a
// grant may exist again now: the agent gets a fresh subscription (a new socket) when whoami lists it.
const RESUBSCRIBE = /^refused:(not_granted|revoked(:.*)?|grant_revoked|paused)$/;

/**
 * The seats the `seatlink init` fleet should serve now, by explicit mapping only.
 *   fileConfig: the config as written (never the in-memory one: a seat this module added is not "chosen")
 *   granted:    whoami's list (parseGranted), or null (an older pot that does not list grants)
 *   stopped:    whoami's `stopped` list, or null
 *   bots:       `orca bot list` ({ ok, bots })
 *   current:    Map agent -> seat spec this fleet serves now (to keep names and to keep a seat while
 *               Orca's bot list cannot be read)
 *   otherServed: Set of agent ids served by any other fleet on this computer; otherBots: their bot ids
 * → { desired: Map agent -> spec, unmapped: [agent], conflicts: [{ agent, why }], stopped: Set, known: bool }
 * known false: whoami did not list grants (older pot): nothing may be added or taken away.
 */
export function desiredSeats({ fileConfig, host, granted, stopped = null, bots, current = new Map(), otherServed = new Set(), otherBots = new Set() }) {
  const desired = new Map();
  const unmapped = [];
  const conflicts = [];
  const stoppedIds = new Set((stopped ?? []).map((s) => s.agent_id));
  if (!Array.isArray(granted)) return { desired: new Map(current), unmapped, conflicts, stopped: stoppedIds, known: false };
  const fleet = managedFleetOf(fileConfig, host);
  const fileSeats = new Map();
  for (const s of fleet?.seats || []) if (s?.mupot_agent_id && s.enabled !== false && !fileSeats.has(s.mupot_agent_id)) fileSeats.set(s.mupot_agent_id, s);
  // Agents a person turned off in the file are never served by a reload.
  const disabled = new Set((fleet?.seats || []).filter((s) => s?.enabled === false).map((s) => s.mupot_agent_id));
  const off = switchedOffBotIds(fileConfig, host);
  const listed = bots?.ok === true && Array.isArray(bots.bots);
  const localBots = listed ? new Map(bots.bots.map((b) => [b.id, b])) : null;
  const taken = new Set([...current.values()].map((s) => s.seat));
  for (const f of fileConfig?.fleets ?? []) for (const s of f.seats || []) if (s?.seat) taken.add(s.seat);
  const botOwner = new Map(); // bot id -> agent, within this plan

  // Agents served now first, so a bot two grants name stays with the agent it already wakes.
  const rank = (g) => (current.has(g.agent_id) ? 2 : fileSeats.has(g.agent_id) ? 1 : 0); // served, then file seats, then the rest
  const order = [...granted].sort((a, b) => rank(b) - rank(a));
  for (const g of order) {
    const agent = g.agent_id;
    if (stoppedIds.has(agent)) {
      conflicts.push({ agent: g, why: "listed_as_stopped" }); // both lists: fail closed
      continue;
    }
    if (otherServed.has(agent) || disabled.has(agent)) continue;
    let spec = fileSeats.get(agent) ?? null;
    if (!spec && g.orca_bot_id) {
      const now = current.get(agent);
      if (now && now.bot_id === g.orca_bot_id) spec = now; // same mapping: same seat, untouched
      else if (!localBots) {
        if (now) spec = now; // Orca unreadable: keep what runs, add nothing new
        else continue;
      } else {
        const bot = localBots.get(g.orca_bot_id);
        if (!bot) {
          conflicts.push({ agent: g, why: "bot_not_on_computer" });
          continue; // mupot names a bot this computer lacks: the old bot is not woken for it either
        } else {
          const t = new Set(taken);
          if (now) t.delete(now.seat);
          spec = seatFor({ name: bot.name, bot_id: bot.id, harness: bot.agent, agent_id: agent }, t, host);
          taken.add(spec.seat);
        }
      }
    }
    if (!spec) {
      unmapped.push(g);
      continue;
    }
    const botId = spec.bot_id ?? null;
    if (botId && off.has(botId)) continue; // switched off by a person
    if (botId && (otherBots.has(botId) || botOwner.has(botId))) {
      // One bot, one agent: the agent that already holds it keeps it (served agents go first).
      conflicts.push({ agent: g, why: "bot_in_use" });
      continue;
    }
    if (botId) botOwner.set(botId, agent);
    desired.set(agent, spec);
  }
  return { desired, unmapped, conflicts, stopped: stoppedIds, known: true };
}

/**
 * What to change. current: Map agent -> { spec, transport }; desired: Map agent -> spec.
 * → { add: [spec], remove: [agent], keep: [agent], why: Map agent -> reason for removal }
 * A seat whose bot changed, or whose subscription mupot refused for good while a grant exists again,
 * is removed and added back (a fresh seat, a fresh subscription; never a second consumer).
 */
export function planReload({ current, desired, stopped = new Set(), mayResubscribe = () => true }) {
  const add = [];
  const remove = [];
  const keep = [];
  const why = new Map();
  for (const [agent, now] of current) {
    const want = desired.get(agent);
    if (!want) {
      remove.push(agent);
      why.set(agent, stopped.has(agent) ? "stopped by a person on mupot" : "no longer granted to this computer");
      continue;
    }
    if ((want.bot_id ?? null) !== (now.spec.bot_id ?? null)) {
      remove.push(agent);
      why.set(agent, "its Orca bot changed");
      add.push(want);
      continue;
    }
    if (RESUBSCRIBE.test(String(now.transport ?? "")) && mayResubscribe(agent)) {
      remove.push(agent);
      why.set(agent, "granted again");
      add.push(want);
      continue;
    }
    keep.push(agent);
  }
  for (const [agent, spec] of desired) if (!current.has(agent)) add.push(spec);
  return { add, remove, keep, why };
}

/**
 * Local Orca bots that no seat serves, that mupot did not grant or stop, and that the file does not
 * turn off: the bots to ask the approval door about (connect-and-wake §5.2).
 */
export function unwokenBots({ fileConfig, host, bots, served, granted, stopped }) {
  if (bots?.ok !== true || !Array.isArray(bots.bots)) return null;
  const byWatching = (s) => fileConfig?.fleets?.some((f) => f.name === s.fleet && !holds(f));
  // A seat mupot refused as not_granted is not woken: its bot is asked for, with the seat's agent.
  const busy = new Set([...served].filter(([, s]) => s.transport !== "refused:not_granted").map(([agent]) => agent));
  const refused = (fileConfig?.fleets ?? []).flatMap((f) => (f.seats || []).map((s) => s.mupot_agent_id)).filter((a) => !busy.has(a));
  const seatAgents = new Map(unwokenSeats(fileConfig, { host, granted: granted ?? [], stopped, refused }).map((s) => [s.bot_id, s.mupot_agent_id]));
  const usedBots = new Set([...served.values()].filter((s) => !byWatching(s) && !(s.transport === "refused:not_granted" && seatAgents.has(s.spec?.bot_id))).map((s) => s.spec?.bot_id).filter(Boolean));
  // Check whoami.stopped by orca_bot_id FIRST, plus granted orca_bot_id and existing agent_id config checks.
  const stoppedBotIds = new Set((stopped ?? []).map((s) => orcaBotIdOf(s)).filter(Boolean));
  const grantedBotIds = new Set((granted ?? []).map((g) => orcaBotIdOf(g)).filter(Boolean));
  const off = new Set();
  // mupot already decided these agents (granted, or stopped by a person): their config bots are never asked for.
  const decided = new Set([...(granted ?? []), ...(stopped ?? [])].map((g) => g.agent_id));
  for (const f of fileConfig?.fleets ?? []) {
    if (f.host && f.host !== host) continue;
    for (const s of f.seats || []) {
      // A switched-off seat of a hand-made fleet speaks for that fleet only.
      if (s?.enabled === false && f.managed_by !== MANAGED_BY) continue;
      if (s?.bot_id && (s.enabled === false || decided.has(s.mupot_agent_id))) off.add(s.bot_id);
    }
  }
  for (const id of stoppedSeatBotIds(fileConfig, { host, granted })) stoppedBotIds.add(id);
  return bots.bots
    .filter((b) => b.paused !== true && !stoppedBotIds.has(b.id) && !usedBots.has(b.id) && !grantedBotIds.has(b.id) && !off.has(b.id))
    .map((b) => (seatAgents.has(b.id) ? { ...b, agent_id: seatAgents.get(b.id) } : b));
}

/**
 * The reload loop, for the life of the service. Each pass: whoami (+ Orca's bot list), the plan, the
 * change, then the approval door for bots not woken yet. Waits 1 minute after a change, doubling to
 * 10 minutes while nothing changes. Never throws; stops on `signal`.
 *   resolve(): resolveGrantedSeats({ ..., explicit: true }) bound by the caller
 *   service: the running service (reloadSeats, servedAgents)
 *   askDoor(bots): asks the approval door for these bots (createApprovalCache().ask bound), or null
 *   onRestart(res): called once when the service cannot add without a restart (socket cap), then stops
 */
export async function watchGrantReload({ fileConfig, host, resolve, service, askDoor = null, log, signal, sleep, current = null, firstMs = WAIT_FIRST_MS, maxMs = WAIT_MAX_MS, onRestart = async () => {}, onPass = () => {}, now = Date.now }) {
  let wait = firstMs;
  const said = new Set(); // lines already logged while their fact holds
  for (const a of current?.unmapped ?? []) said.add(`unmapped:${a.agent_id}`); // the start already said these
  const resubscribed = new Map();
  let lastAskKey = null;
  let askedUntil = Infinity; // when the open request runs out and may be made again
  let openIds = null; // the bots of the request that is open
  const sayOnce = (key, line) => {
    if (said.has(key)) return;
    said.add(key);
    log(line);
  };
  while (!signal?.aborted) {
    await sleep(wait, signal);
    if (signal?.aborted) return;
    let changed = false;
    try {
      const res = await resolve();
      if (res?.state === "approved") {
        const r = await reloadOnce({ res, fileConfig, host, service, log, sayOnce, said, resubscribed });
        if (r.restart) {
          await onRestart(r);
          return;
        }
        changed = r.changed;
        // Keep asking for bots that are not granted yet: once per change of the set.
        const unwoken = unwokenBots({ fileConfig, host, bots: res.bots, served: service.servedAgents(), granted: res.granted, stopped: res.stopped });
        if (unwoken && askDoor) {
          const specs = approvalBots(unwoken.map((b) => ({ name: b.name, agent_id: b.agent_id ?? null, orca_bot_id: b.id }))).map((b) => ({ name: b.name, ...(b.agent_id ? { agent_id: b.agent_id } : {}), orca_bot_id: b.orca_bot_id }));
          const names = specs.map((b) => b.name);
          const askKey = JSON.stringify(specs.map((b) => b.orca_bot_id ?? b.name));
          // A longer list would replace a link that is open: it waits until that one is decided
          // (one of its bots is no longer waiting) or has run out.
          const waiting = new Set(unwoken.map((b) => b.id));
          const open = openIds !== null && now() < askedUntil && openIds.every((id) => waiting.has(id));
          if (specs.length && !open && (askKey !== lastAskKey || now() >= askedUntil)) {
            openIds = null;
            lastAskKey = askKey;
            askedUntil = Infinity;
            changed = true;
            const answer = await askDoor(specs).catch(() => null);
            if (!answer || (!answer.ok && answer.retry !== false)) lastAskKey = null; // transient: ask again next pass
            if (answer?.ok) {
              askedUntil = answer.expiresAt > now() ? answer.expiresAt : now() + 24 * 60 * 60_000;
              openIds = specs.map((b) => b.orca_bot_id).filter(Boolean);
            }
            if (answer?.ok) for (const n of names) log(`bot "${n}" is not woken yet: waiting for approval (${answer.url})`);
            else if (answer?.reason === "already_enrolled") log(`not woken yet: ${names.join(", ")}. This mupot cannot take a request for more bots on an approved computer yet (it answers already_enrolled): ask your admin to grant them`);
            else if (answer) log(`not woken yet: ${names.join(", ")}. ${approvalNote(answer, { service: true }) ?? ""}`.trim());
          } else if (!specs.length) lastAskKey = null;
        }
      }
      onPass(res);
    } catch (e) {
      // A pass that fails half way changes nothing more; the next pass works the plan out again.
      log(`grant reload: pass failed (${e?.code ?? e?.name ?? "error"}); trying again later`);
    }
    wait = changed ? firstMs : Math.min(wait * 2, maxMs);
  }
}

/** One reload against the running service. Exported for tests. → { changed, restart, added, removed } */
export async function reloadOnce({ res, fileConfig, host, service, log, sayOnce = (_k, l) => log(l), said = new Set(), resubscribed = new Map(), now = Date.now, resubscribeEveryMs = WAIT_MAX_MS }) {
  const fleet = managedFleetOf(fileConfig, host);
  if (!fleet) return { changed: false, restart: false, added: [], removed: [] };
  const served = service.servedAgents();
  const current = new Map();
  const otherServed = new Set();
  const otherBots = new Set();
  for (const [agent, seat] of served) {
    if (seat.fleet === fleet.name) current.set(agent, { spec: seat.spec, transport: seat.transport });
    else if (seat.holds !== false) {
      // A fleet made by hand that only watches holds neither its agent nor its bot.
      otherServed.add(agent);
      if (seat.spec?.bot_id) otherBots.add(seat.spec.bot_id);
    }
  }
  const currentSpecs = new Map([...current].map(([a, c]) => [a, c.spec]));
  const d = desiredSeats({ fileConfig, host, granted: res.granted, stopped: res.stopped, bots: res.bots, current: currentSpecs, otherServed, otherBots });
  if (!d.known) return { changed: false, restart: false, added: [], removed: [] };
  for (const a of d.unmapped) sayOnce(`unmapped:${a.agent_id}`, `grant reload: mupot granted "${a.name || a.slug || a.agent_id}" to this computer but did not say which Orca bot it is (no orca_bot_id), so it is not woken. Seatlink never picks a bot by name. Run seatlink init to choose its bot, or update mupot`);
  for (const c of d.conflicts) sayOnce(`conflict:${c.agent.agent_id}:${c.why}`, `grant reload: "${c.agent.name || c.agent.agent_id}" is not woken (${c.why === "bot_in_use" ? "its Orca bot already wakes another agent" : c.why === "bot_not_on_computer" ? "mupot names an Orca bot this computer does not have" : "mupot lists it as both granted and stopped"})`);
  // Facts that no longer hold may be said again later.
  const unmappedNow = new Set(d.unmapped.map((a) => `unmapped:${a.agent_id}`));
  const conflictsNow = new Set(d.conflicts.map((c) => `conflict:${c.agent.agent_id}:${c.why}`));
  for (const k of [...said]) if ((k.startsWith("unmapped:") && !unmappedNow.has(k)) || (k.startsWith("conflict:") && !conflictsNow.has(k))) said.delete(k);

  // A subscription mupot refused is tried again at most once per resubscribeEveryMs per agent, so a
  // pot whose whoami and ticket disagree cannot make this loop churn sockets.
  const mayResubscribe = (agent) => !(now() - (resubscribed.get(agent) ?? -Infinity) < resubscribeEveryMs);
  const plan = planReload({ current, desired: d.desired, stopped: d.stopped, mayResubscribe });
  for (const agent of plan.remove) if (plan.why.get(agent) === "granted again") resubscribed.set(agent, now());
  if (!plan.add.length && !plan.remove.length) return { changed: false, restart: false, added: [], removed: [] };
  const out = await service.reloadSeats({ fleet, hostAgentId: res.hostAgentId ?? fleet.host_agent_id ?? null, remove: plan.remove, add: plan.add });
  for (const agent of plan.remove) {
    const seat = served.get(agent);
    if (seat && out.removed.includes(seat.name) && !plan.add.some((s) => s.mupot_agent_id === agent)) log(`grant reload: stopped waking ${seat.name} (${plan.why.get(agent)})`);
  }
  for (const name of out.added) log(`grant reload: now waking ${name}`);
  for (const s of out.skipped) log(`grant reload: ${s.seat} not added (${s.why})`);
  if (out.restart) log("grant reload: this service has opened as many sockets for new bots as it may; restarting once to put them on one socket");
  return { changed: out.added.length > 0 || out.removed.length > 0, restart: out.restart, added: out.added, removed: out.removed };
}
