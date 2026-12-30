// The background service's half of "nobody types an id": before it starts, it asks mupot which
// agents this computer may wake (lib/host-identity.mjs) and adds a seat, in memory, for each one that
// maps to exactly one free local Orca bot (lib/grant-seats.mjs). The config file is never rewritten.
//
// While it waits (computer not approved yet, or approved with no bot granted yet), it asks again
// quietly: after a minute, doubling to every 4 minutes. When the answer would serve new bots, it
// says so and asks to be restarted (exit RESTART_CODE; the systemd unit and the LaunchAgent restart
// a non-zero exit), so the new seats start the normal way. Only the fleet `seatlink init` manages is
// ever changed; a hand-made config is served exactly as written.

import { loadHostKey } from "./channel.mjs";
import { ORCA_BOT_ID_RE, orcaBotIdOf, whoamiByKey, publicXOf, WAIT_FIRST_MS, WAIT_MAX_MS } from "./host-identity.mjs";
import { MAX_BOTS, approvalBots, approvalBotSpecs, approvalName, makeApprovalReasonLog, requestApproval, waitingWordsFor } from "./approval-link.mjs";
import { MANAGED_BY, holds, stoppedSeatBotIds, switchedOffBotIds, unansweredSeats, unwokenSeats, withGrantedSeats } from "./grant-seats.mjs";
import { desiredSeats } from "./grant-reload.mjs";

export const RESTART_CODE = 76;
// Four minutes: with the 30 s the service manager waits before a restart, a bot is woken within five.
export const DISCOVERY_INTERVAL_MS = 4 * 60_000;
// A seat the channel keeps turning away although mupot lists its agent is tried again by a restart,
// but only by a process that has run this long: at most one such restart an hour.
export const HEAL_AFTER_MS = 60 * 60_000;
export const REQUEST_LIFE_MS = 24 * 60 * 60_000; // how long mupot keeps a request open
export const CHANNEL_ANSWER_MS = 60_000; // the usual time for the channel to have answered for every seat
const NOT_ALLOWED = /^refused:(not_granted|revoked(:.*)?|grant_revoked|paused)$/; // the channel: this computer may not hear it
const ENDED = /^refused:(revoked(:.*)?|grant_revoked)$/; // the channel: somebody ended it
const TAKEN_BACK = /^refused:revoked:/; // ended while the stream was open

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
        const bots = approvalBotSpecs({ seats: fleet.seats, listed, off: switchedOffBotIds(config, host) });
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
    if (f === fleet || !holds(f) || (f.host && f.host !== host)) continue;
    for (const s of f.seats || []) {
      if (s?.enabled === false) continue;
      if (s?.mupot_agent_id) otherServed.add(s.mupot_agent_id);
      if (s?.bot_id) otherBots.add(s.bot_id);
    }
  }
  const d = desiredSeats({ fileConfig: config, host, granted: r.granted, stopped: r.stopped ?? null, bots: listed, otherServed, otherBots });
  const fileAgents = new Set((fleet.seats || []).map((s) => s?.mupot_agent_id));
  const seats = d.known ? [...d.desired.values(), ...(fleet.seats || []).filter((s) => s?.enabled === false)] : fleet.seats || [];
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
  if (Array.isArray(res.granted) && !res.granted.length) parts.push("mupot has approved this computer. Waiting for the approval of your bots, on the bot's page in mupot; checking again now and then until the first ones are approved");
  if (res.added.length) parts.push(res.explicit ? `approved bots mapped by mupot to this computer's Orca bots: ${res.added.join(", ")}` : `approved bots found by name: ${res.added.join(", ")}`);
  for (const a of res.unmapped ?? []) parts.push(`mupot granted "${a.name || a.slug || a.agent_id}" to this computer but did not say which Orca bot it is, so it is not woken (seatlink never picks a bot by name; run seatlink init to choose it)`);
  if (res.botsListed === false) parts.push("could not list Orca bots (is Orca running?); approved bots are matched once it is");
  for (const a of res.ambiguous) {
    if (a.boundConflict) {
      const botLabel = a.choices[0]?.name ? ` "${a.choices[0].name}"` : "";
      parts.push(`mupot bound more than one agent to Orca bot${botLabel} (id "${a.boundConflict}"), so "${a.agent.name || a.agent.slug}" is not woken: ask your admin to fix the conflicting binding`);
    } else {
      parts.push(a.labelMissing ? `mupot says "${a.agent.name || a.agent.slug}" runs as the Orca bot "${a.labelMissing}", but no bot here has that name: not woken; run seatlink init to choose` : `more than one Orca bot could be "${a.agent.name || a.agent.slug}" (${a.choices.map((b) => b.name).join(", ")}): run seatlink init to choose`);
    }
  }
  for (const a of res.unmatched) {
    parts.push(
      a.orca_bot_id_invalid
        ? `mupot sent an invalid Orca bot id for "${a.name || a.slug}": not woken; end the wake on the bot's page in mupot and set it up again, or ask an admin`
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
  return f ? JSON.stringify((f.seats || []).filter((s) => s.enabled !== false).map((s) => s.mupot_agent_id).sort()) : "";
};

/**
 * Local Orca bots that are ungranted, non-paused, non-stopped, and not already served/disabled on
 * this host. Checks `whoami.stopped` by `orca_bot_id` FIRST (plus `agent_id` via configured seats)
 * so renaming a stopped local bot never re-opens an `add_bots` approval request.
 * `unwoken`: seats of the config that are not woken yet (unwokenSeats); their bots are not left out.
 * Returns null when Orca cannot be listed.
 */
export function discoverableBots({ config, host, bots, granted = [], stopped = [], unwoken = [] }) {
  if (bots?.ok !== true || !Array.isArray(bots.bots)) return null;
  const stoppedBotIds = new Set();
  for (const s of stopped ?? []) {
    const botId = orcaBotIdOf(s);
    if (botId) stoppedBotIds.add(botId);
  }
  const grantedBotIds = new Set();
  for (const g of granted ?? []) {
    const botId = orcaBotIdOf(g);
    if (botId) grantedBotIds.add(botId);
  }
  // Every bot a seat names is left alone, except a switched-off seat of a hand-made fleet: that one says
  // only that its fleet does not wake the bot.
  const excludedConfigBots = new Set();
  for (const f of config?.fleets ?? []) {
    if (f.host && f.host !== host) continue;
    for (const s of f.seats || []) if (s?.bot_id && (f.managed_by === MANAGED_BY || (s.enabled !== false && holds(f)))) excludedConfigBots.add(s.bot_id);
  }
  for (const id of stoppedSeatBotIds(config, { host, granted })) stoppedBotIds.add(id);
  for (const s of unwoken) excludedConfigBots.delete(s.bot_id);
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

/**
 * Phase 1: while `stillWaiting`, asks whoami with exponential backoff and calls `onChange(res)`
 * once the served set changes. When the host is already enrolled with zero grants, local bot
 * discovery runs alongside the first-grant wait so newly created local bots trigger an `add_bots`
 * approval request and reconcile once approved.
 * Phase 2: once approved with a grant list, looks at local `listBots()` every `discoveryMs` (4m).
 * While a bot here is not woken (not paused, not switched off), each look also asks whoami once, so a
 * bot allowed in mupot starts within five minutes, whatever came first; with every bot woken there is
 * no network call. A new ungranted bot opens a v2 `add_bots` request (once; asked again only after it
 * expires), and whoami is then asked on the grant poll interval (`firstMs..maxMs`, at most
 * `discoveryMs`). After `no_bots_to_add` whoami is asked at once. A bot somebody ended is not asked
 * for; allowed again, it starts the same way.
 * A seat the channel turned away whose agent mupot lists at two looks in a row is tried again by a
 * restart, once this process has run for HEAL_AFTER_MS (`uptimeMs()`), whatever turned it away.
 * A seat of the config that mupot refused as not_granted (`transports()`: agent id → the channel's
 * state for it) counts as a bot not woken yet: asked for under the same limits, and `onChange` once
 * mupot lists its agent.
 * Nothing is asked for before the channel has answered for every live seat of this computer (or
 * CHANNEL_ANSWER_MS has passed): a list without the seats it is about to refuse is another request,
 * and mupot would close the open one, whose link `connect` showed.
 * An error in one round is logged in one line and the next round goes on. Never throws; stops on `signal`.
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
  uptimeMs = () => process.uptime() * 1000,
  firstMs = WAIT_FIRST_MS,
  maxMs = WAIT_MAX_MS,
  discoveryMs = DISCOVERY_INTERVAL_MS,
  reasonLog = makeApprovalReasonLog(log),
  transports = () => new Map(),
}) {
  const refused = () => [...transports()].filter(([, state]) => state === "refused:not_granted").map(([agent]) => agent);
  const unwoken = (r) => unwokenSeats(config, { host, granted: r.granted, stopped: r.stopped, refused: refused() });
  const discoverable = (r, bots) => {
    const ended = new Set(running().filter((s) => ENDED.test(stateOf(s))).map((s) => s.bot_id));
    return discoverableBots({ config: r.config, host, bots, granted: r.granted, stopped: r.stopped ?? [], unwoken: unwoken(r) })?.filter((b) => !ended.has(b.id)) ?? null;
  };
  // The seats this process runs, with what the channel says about each.
  const running = () => (current.config.fleets ?? []).filter((f) => !f.host || f.host === host).filter(holds).flatMap((f) => f.seats || []).filter((s) => s.enabled !== false);
  const stateOf = (seat) => String(transports().get(seat.mupot_agent_id) ?? "");
  // A seat the channel turned away whose agent mupot lists now: only a restart starts it. One that was
  // turned away while listed is left alone, until it has been seen off the list or was ended on the stream.
  const atStart = new Set((current.granted ?? []).map((g) => String(g.agent_id).toLowerCase()));
  const agentOf = (seat) => String(seat.mupot_agent_id).toLowerCase();
  const listedIn = (next) => new Set((next.granted ?? []).map((g) => String(g.agent_id).toLowerCase()));
  // Seats the channel turned away although this list names their agent.
  const awayButListed = (next) => {
    const listed = listedIn(next);
    return running().filter((s) => NOT_ALLOWED.test(stateOf(s)) && listed.has(agentOf(s)));
  };
  const awaySince = new Map(); // agent id → the age at the first of the looks in a row that found it so
  // In a row: a seat that is heard again, or that a list leaves out, is counted anew.
  const forgetAllBut = (seats) => {
    const away = new Set(seats.map(agentOf));
    for (const a of [...awaySince.keys()]) if (!away.has(a)) awaySince.delete(a);
  };
  const sawList = (next) => {
    const listed = listedIn(next);
    for (const a of [...atStart]) if (!listed.has(a)) atStart.delete(a);
    const away = awayButListed(next);
    forgetAllBut(away);
    for (const a of away.map(agentOf)) if (!awaySince.has(a)) awaySince.set(a, uptimeMs());
  };
  const nameOf = (s) => s.bot_name ?? s.seat;
  const allowedNow = (next) => awayButListed(next).filter((s) => TAKEN_BACK.test(stateOf(s)) || !atStart.has(agentOf(s))).map(nameOf);
  // Turned away at an earlier look too (not the same round), and this process is old enough to try again.
  const healing = (next) => {
    if (uptimeMs() < HEAL_AFTER_MS) return [];
    const apart = Math.min(firstMs, discoveryMs);
    return awayButListed(next).filter((s) => uptimeMs() - (awaySince.get(agentOf(s)) ?? uptimeMs()) >= apart).map(nameOf);
  };
  // Bots that are here, could be woken and are not: not paused, not switched off, no seat that is heard.
  const notWoken = (listed) => {
    if (listed?.ok !== true) return [];
    const heard = new Set(running().filter((s) => !/^(refused:|removed$)/.test(stateOf(s))).map((s) => s.bot_id));
    const off = switchedOffBotIds(config, host);
    return listed.bots.filter((b) => b.paused !== true && !heard.has(b.id) && !off.has(b.id));
  };
  let wait = Math.min(firstMs, discoveryMs);
  const servedPairs = (c) => (managedFleet(c, host)?.seats || []).filter((s) => s.enabled !== false).map((s) => `${s.mupot_agent_id} ${s.bot_id}`);
  // Something to start that this process does not run. Without Orca's list nothing is compared.
  const toStart = (next) => {
    const has = new Set(servedPairs(current.config));
    return servedPairs(next.config).some((p) => !has.has(p)) || allowedNow(next).length > 0;
  };
  const changed = (next) => next.botsListed !== false && (toStart(next) || healing(next).length > 0);
  // `why`: the line for the log when the only reason is a seat that stayed turned away.
  const restartFor = (next) => {
    const late = healing(next);
    const why = toStart(next) ? null : `mupot lists ${late.join(", ")} for this computer at two looks in a row, but the channel still turns ${late.length === 1 ? "it" : "them"} away: restarting to try again (at most once an hour)`;
    return onChange({ ...next, added: [...new Set([...next.added, ...allowedNow(next), ...late])], why });
  };
  // What was last said. Worked out at the first check, not now: a link asked for in the background
  // (deferApproval) has been logged by then and sits on `current`.
  let said;
  let first = true;
  let res = current;
  const fleet = managedFleet(config, host);
  const api = config.mupot_api_url || "https://mupot.mumega.com";
  const hostKey = () => (fleet?.host_key_file ? loadHostKey(fleet.host_key_file) : null);

  // Track only bot IDs actually included in a sent discovery request (or non-retryable refusal) so:
  // (a) already-ungranted local bots present at startup are recovered/reconciled across restarts
  //     (mupot gives back the request that is open when the list is the same),
  // (b) batches exceeding MAX_BOTS (16) never silently advance the seen baseline for overflow bots,
  // (c) idle steady state makes zero network calls when no unseen ungranted local bot remains.
  const seenBotIds = new Set();
  const askedAt = new Map(); // bot id → when it was last asked for
  let lapsed = false; // a request ran out: ask whoami again before asking for its bots
  const pruneSeen = (found) => {
    const active = new Set(found.map((b) => b.id));
    for (const id of [...seenBotIds]) if (!active.has(id)) seenBotIds.delete(id);
  };

  let pendingApproval = null; // { botIds: Set<string>, expiresAt: number } | null

  // A request that has run out: its bots count as not asked.
  const expirePending = () => {
    if (!pendingApproval || now() < pendingApproval.expiresAt) return;
    for (const id of pendingApproval.botIds) seenBotIds.delete(id);
    pendingApproval = null;
    lapsed = true;
  };

  const answerBy = now() + CHANNEL_ANSWER_MS;
  const channelAnswer = async () => {
    while (!signal?.aborted && now() < answerBy && unansweredSeats(current.config, { host, states: transports() }).length) await sleep(1000, signal);
  };

  const discoverDelta = async (snapshot, listed, { includePending = false } = {}) => {
    await channelAnswer();
    if (signal?.aborted) return { opened: false };
    expirePending();
    const key = hostKey();
    if (!key || !config.mupot_tenant) return { opened: false };
    const found = discoverable(snapshot, listed);
    const seatAgents = new Map(unwoken(snapshot).map((s) => [s.bot_id, s.mupot_agent_id]));
    // A bot with a seat is asked for with that seat's agent, so the seat is the one that wakes.
    const spec = (b) => ({ name: b.name, agent_id: seatAgents.get(b.id) ?? null, orca_bot_id: b.id });
    if (!found) return { opened: false };
    pruneSeen(found);
    if (!found.length) {
      pendingApproval = null;
      return { opened: false };
    }
    const unseen = found.filter((b) => !seenBotIds.has(b.id));
    if (!unseen.length) return { opened: false };
    let batchSpecs;
    let pool;
    if (includePending && pendingApproval) {
      // Keep already-pending bots ahead of alphabetically-earlier overflow bots before capping to MAX_BOTS.
      const pendingBots = found.filter((b) => pendingApproval.botIds.has(b.id));
      const pendingSpecs = approvalBots(
        pendingBots.map(spec),
        { cap: true },
      );
      const slots = Math.max(0, MAX_BOTS - pendingSpecs.length);
      const unseenSpecs = slots > 0
        ? approvalBots(
            unseen.map(spec),
            { cap: false },
          ).slice(0, slots)
        : [];
      // No further bot fits beside the pending ones: the same request is not made or said again.
      if (!unseenSpecs.length) return { opened: false };
      batchSpecs = approvalBots([...pendingSpecs, ...unseenSpecs], { cap: true });
      pool = [...pendingBots, ...unseen];
    } else {
      // Over the cap, the bots never asked for (then the longest ago) go first.
      pool = unseen.length > MAX_BOTS && unseen.some((b) => askedAt.has(b.id))
        ? [...unseen].sort((a, b) => (askedAt.get(a.id) ?? 0) - (askedAt.get(b.id) ?? 0)).slice(0, MAX_BOTS)
        : unseen;
      batchSpecs = approvalBots(
        pool.map(spec),
        { cap: true },
      );
    }
    if (!batchSpecs.length) return { opened: false };
    const batchIdSet = new Set(batchSpecs.map((b) => b.orca_bot_id).filter(Boolean));
    const batchBots = pool.filter((b) => batchIdSet.has(b.id));
    const ask = { api, tenant: config.mupot_tenant, key, computer: host, bots: batchSpecs, fetchImpl };
    let answer = null;
    try {
      answer = await (approvals ? approvals.ask(ask) : requestApproval(ask));
    } catch {
      answer = null;
    }
    if (answer?.ok) {
      const sentIds = Array.isArray(answer.sent?.botIds) && answer.sent.botIds.length
        ? answer.sent.botIds
        : batchSpecs.map((b) => b.orca_bot_id).filter(Boolean);
      const sentIdSet = new Set(sentIds);
      for (const id of sentIdSet) {
        seenBotIds.add(id);
        askedAt.set(id, now());
      }
      const sentBots = batchBots.filter((b) => sentIdSet.has(b.id));
      pendingApproval = {
        botIds: sentIdSet,
        expiresAt: answer.expiresAt > now() ? answer.expiresAt : now() + REQUEST_LIFE_MS,
      };
      const names = answer.sent?.bots?.length ? answer.sent.bots : sentBots.map((b) => b.name);
      const what = sentBots.some((b) => seatAgents.has(b.id)) ? `Orca bot${names.length === 1 ? "" : "s"} not woken yet` : `new Orca bot${names.length === 1 ? "" : "s"} found`;
      log(`${what} (${names.join(", ")}): open this link to approve (Code: ${answer.code})\n${answer.url}`);
      if (onDiscovery) await onDiscovery(answer, sentBots);
      return { opened: true, answer, found: sentBots };
    }
    if (answer) {
      reasonLog(answer);
      if (answer.retry === false) {
        for (const id of batchIdSet) seenBotIds.add(id);
      }
      if (onDiscovery) await onDiscovery(answer, batchBots);
    }
    return { opened: false, answer, found: batchBots };
  };

  // One signed whoami. → true when it asked for the restart, null when mupot gave no list.
  const look = async () => {
    const next = await resolveGrantedSeats({ config, host, fetchImpl, listBots, approvals });
    if (next?.state !== "approved" || !Array.isArray(next.granted)) return null;
    res = next;
    sawList(next);
    if (!changed(next)) return false;
    await restartFor(next);
    return true;
  };
  // "No bots to add": mupot has each as allowed or stopped, so whoami is asked at once.
  const discover = async (snapshot, listed, opts) => {
    const d = await discoverDelta(snapshot, listed, opts);
    return { ...d, restarted: d.answer?.reason === "no_bots_to_add" && (await look()) === true };
  };

  const failed = (e) => log(`bot lookup: this round failed (${String(e?.message ?? e).split("\n")[0]}); trying again`);

  while (stillWaiting(res) && !signal?.aborted) {
    await sleep(wait, signal);
    if (signal?.aborted) return;
    wait = Math.min(wait * 2, maxMs, discoveryMs);
    try {
      res = await resolveGrantedSeats({ config, host, fetchImpl, listBots, approvals });
      // One line when the reason there is no link changes (the same refusal on every retry is not repeated).
      if (res.state === "waiting" && res.reason === "not_enrolled") reasonLog(res.approval);
      const line = describe(res);
      const before = first ? describe(current) : said;
      first = false;
      if (line && line !== before) log(line);
      said = line;
      if (res.state === "approved") sawList(res);
      if (changed(res)) {
        await restartFor(res);
        return;
      }
      // Enrolled host with zero grants: run local discovery alongside first-grant wait so newly
      // created local bots trigger add_bots and reconcile once approved.
      if (res.state === "approved" && Array.isArray(res.granted) && res.granted.length === 0 && res.botsListed !== false) {
        const d = await discover(res, res.bots, { includePending: true });
        if (d.restarted) return;
        if (d.opened) wait = Math.min(firstMs, discoveryMs);
      }
    } catch (e) {
      failed(e);
    }
  }

  if (signal?.aborted || res?.state !== "approved" || !Array.isArray(res.granted)) return;
  if (!hostKey() || !config.mupot_tenant) return;

  // Recover/reconcile any already-ungranted local bots present at startup (e.g. across service
  // restarts while an approval link is open). Zero network calls when none exist.
  const soon = Math.min(firstMs, discoveryMs);
  let reconcileWait = soon;
  if (!pendingApproval && res.botsListed !== false && res.bots) {
    try {
      const d = await discover(res, res.bots);
      if (d.restarted) return;
      if (d.opened) reconcileWait = soon;
    } catch (e) {
      failed(e);
    }
  }

  while (!signal?.aborted) {
    expirePending();

    if (pendingApproval) {
      // An add_bots approval is outstanding: reconcile via resolveGrantedSeats on the grant poll
      // interval until the requested bot(s) are granted, stopped/cleared, or the request expires.
      await sleep(reconcileWait, signal);
      if (signal?.aborted) return;
      reconcileWait = Math.min(reconcileWait * 2, maxMs, discoveryMs);
      try {
        const next = await resolveGrantedSeats({ config, host, fetchImpl, listBots, approvals });
        if (next?.state !== "approved" || !Array.isArray(next.granted)) continue;
        res = next;
        sawList(res);
        if (changed(res)) {
          await restartFor(res);
          return;
        }
        const remaining = discoverable(res, res.bots);
        if (remaining) {
          pruneSeen(remaining);
          const stillPending = remaining.filter((b) => pendingApproval.botIds.has(b.id));
          const unseen = remaining.filter((b) => !seenBotIds.has(b.id));
          if (!stillPending.length) {
            pendingApproval = null;
            if (unseen.length) {
              const d = await discover(res, res.bots);
              if (d.restarted) return;
              if (d.opened) reconcileWait = soon;
            }
          } else if (unseen.length && stillPending.length < MAX_BOTS) {
            const d = await discover(res, res.bots, { includePending: true });
            if (d.restarted) return;
            if (d.opened) reconcileWait = soon;
          }
        }
        expirePending();
      } catch (e) {
        failed(e);
      }
      continue;
    }

    // Idle: a look at Orca every `discoveryMs`. While a bot here is not woken, one whoami per look, since
    // somebody may have allowed it on its page or ended one; with every bot woken, no network call.
    await sleep(discoveryMs, signal);
    if (signal?.aborted) return;
    try {
      let listed = await listBots();
      // With every bot heard there is no look, so what is heard again is forgotten here.
      forgetAllBut(running().filter((s) => NOT_ALLOWED.test(stateOf(s))));
      // A seat that is no bot (a terminal) is looked after too while the channel turns it away.
      if (lapsed || notWoken(listed).length || running().some((s) => !s.bot_id && NOT_ALLOWED.test(stateOf(s)))) {
        const answered = await look();
        if (answered) return;
        if (answered === null) continue; // no list from mupot: nothing is asked
        lapsed = false;
        listed = res.bots;
      }
      const d = await discover(res, listed);
      if (d.restarted) return;
      if (d.opened) reconcileWait = soon;
    } catch (e) {
      failed(e);
    }
  }
}
