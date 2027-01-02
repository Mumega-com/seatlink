// `seatlink doctor`: per bot, in plain words — does Orca know it, is it signed in, is it granted,
// is the stream open, when was its last wake. Every failure says what happened, what to do and
// who acts. `--self-test <bot>` proves one wake end to end.
//
// Network: one version check (the GitHub releases list); per host identity with no host id in the
// config, ONE signed "which host holds this key" lookup (lib/host-identity.mjs); and per host identity, ONE signed ticket request —
// the same request the service makes when it connects. The ticket that comes back is single-use,
// lives 60 s, is never printed or stored, and is simply dropped: no socket is opened, so the
// running service's stream is not disturbed. `--offline` skips both.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { loadConfigOrNull } from "./cli-config.mjs";
import { laterWords, listBots, MANAGED_BY, plain } from "./init.mjs";
import { resolveGrantedSeats } from "../grant-watch.mjs";
import { keyFileProblem, publicKeyX } from "./hostkey.mjs";
import { serviceStatus, findOtherServers, notOrca } from "./service-install.mjs";
import { SWITCH_STEPS } from "./switch.mjs";
import { versionCheck } from "./update.mjs";
import { currentVersion } from "./version.mjs";
import { seatAuth } from "../auth.mjs";
import { loadHostKey, mintHostTicket } from "../channel.mjs";
import { whoamiByKey } from "../host-identity.mjs";
import { approvalBotSpecs, requestApproval, waitingWordsFor } from "../approval-link.mjs";
import { mailTarget } from "../bot-seat.mjs";
import { holds, switchedOffBotIds } from "../grant-seats.mjs";
import { grantReloadEnabled } from "../grant-reload.mjs";
import { serveMode } from "../serve-lock.mjs";
import { STATE_DIR } from "../state.mjs";
import { readHealth, lastReceipts } from "../health.mjs";
import { sendMupotMessage } from "../mupotcall.mjs";
import { signingFleet, usageWords } from "../usage-report.mjs";

// Plain words for the server's per-agent and per-host refusal codes (lib/channel.mjs).
const GRANT_WORDS = {
  not_granted: { what: "mupot has no wake grant for this bot on this computer.", todo: "Open the bot's page in mupot, press Set up wake, then Confirm. Whoever owns the bot and this computer can do that. On an older mupot, or for somebody else's bot, an admin or the team's lead does it.", who: "the bot's owner" },
  grant_revoked: { what: "The wake grant for this bot was revoked.", todo: "Somebody ended it. If that was not meant: Set up wake on the bot's page, then restart Seatlink (`seatlink service restart`).", who: "the bot's owner" },
  held_by_other_host: { what: "Another computer already wakes this bot (one agent, one waker).", todo: "If this computer should wake it: end the other one on the bot's page in mupot, then set up this one. The bot's owner can do that; for somebody else's bot, an admin or the team's lead.", who: "the bot's owner" },
  agent_inactive: { what: "This mupot agent is not active.", todo: "Check the agent id in your config (seatlink init), or ask your admin why it is inactive.", who: "you, then your admin" },
  host_inactive: { what: "This computer's mupot host identity is not active.", todo: "Ask your admin to reactivate the host agent.", who: "your admin" },
  host_key_revoked: { what: "mupot revoked this computer's key.", todo: "Ask your admin. A new key needs a new enrollment (move the key file away, run seatlink init).", who: "your admin" },
};
const HOST_WORDS = {
  host_key_refused: (h, x, verbose) => ({ what: "mupot does not accept this computer's key yet.", todo: `Send this code to your admin: ${x}. They register it on this computer's host agent${verbose ? ` (register_agent_key { agent: "${h}", public_key: "${x}" })` : ""}.`, who: "your admin" }),
  channel_unavailable: () => ({ what: "This mupot has no wake channel.", todo: "Check the mupot address in your config. If it is right, the mupot team must turn the channel on.", who: "mupot admins" }),
  bad_request: () => ({ what: "mupot refused the wake request as malformed.", todo: "Run `seatlink update`, then `seatlink init` again to check each bot's agent id.", who: "you" }),
};

// Whatever the channel said: whoami lists the agent as one somebody ended.
const ENDED_WORDS = { what: "Somebody ended its waking.", todo: "To have it woken again: open its page in mupot, press Set up wake, then Confirm.", who: "the bot's owner" };
const RETRY_WORDS = "The service tries again by itself within the hour. At once: seatlink service restart";
const AWAY = /^refused:(not_granted|revoked(:.*)?|grant_revoked|paused)$/;

const ago = (ms) => (ms < 90_000 ? `${Math.round(ms / 1000)} s ago` : ms < 90 * 60_000 ? `${Math.round(ms / 60_000)} min ago` : ms < 36 * 3600_000 ? `${Math.round(ms / 3600_000)} h ago` : `${Math.round(ms / 86400_000)} days ago`);

export async function doctor(opts, deps) {
  const { io } = deps;
  const now = deps.now ?? Date.now;
  const stateDir = deps.stateDir ?? STATE_DIR;
  let problems = 0;
  const fail = (f) => {
    problems++;
    io.fail(f);
  };

  io.say(`Seatlink doctor — ${deps.hostName}`);
  io.say("");
  io.say("Seatlink");
  const version = currentVersion(deps.pluginDir);
  if (opts.offline) io.ok(`Version ${version} (not checked for updates: --offline)`);
  else {
    const v = await versionCheck({ fetchImpl: deps.fetchImpl ?? fetch, ...(deps.releasesApi ? { api: deps.releasesApi } : {}), current: version });
    if (!v.ok) io.note(`Version ${version}. Could not check for updates (${v.reason}). ${v.todo}`);
    else if (v.behind) io.note(`Version ${version}. A newer seatlink is out (${v.latest}): run seatlink update.`);
    else io.ok(`Version ${version}, the latest.`);
  }

  const c = loadConfigOrNull(deps);
  if (c.error) {
    fail({ what: `Your config ${c.file} cannot be read: ${c.error.message}`, todo: c.error.next ?? "Fix it, or run seatlink connect.", who: "you" });
    return 1;
  }
  if (!c.config) {
    fail({ what: `There is no config yet (${c.file}).`, todo: "Run: seatlink connect", who: "you" });
    return 1;
  }
  io.ok(`Config: ${c.file}`);
  const health = readHealth({ file: path.join(stateDir, "service-status.json"), now });
  // What the running service found wrong with its own `orca`, which this terminal may not share.
  if (health?.fresh && typeof health.snapshot.problem === "string") fail({ what: `The background service wakes nothing: ${plain(health.snapshot.problem, 600)}.`, todo: "It asks again every few minutes and goes on by itself once Orca answers.", who: "you" });
  const cfg = c.config;
  const api = (cfg.mupot_api_url || "https://mupot.mumega.com").replace(/\/$/, "");
  const fleets = cfg.fleets.filter((f) => !f.host || f.host === deps.hostName);
  const seats = fleets.flatMap((f) => (f.seats || []).filter((s) => s.enabled !== false).map((s) => ({ spec: s, fleet: f })));
  const managed = fleets.find((f) => f.managed_by === MANAGED_BY);
  // Bots the running service wakes and the file does not hold: its own report names them.
  const remembered = [];
  for (const row of health?.fresh ? health.snapshot.seats : []) {
    const fleet = fleets.find((f) => f.name === row.fleet) ?? managed;
    if (!fleet || !row.seat || !row.agent_id || row.transport === "removed" || seats.some(({ spec }) => spec.seat === row.seat)) continue;
    remembered.push({ spec: { seat: row.seat, mupot_agent_id: row.agent_id, delivery_kind: row.delivery_kind, bot_id: row.bot }, fleet });
  }
  seats.push(...remembered);
  if (!seats.length && managed) {
    // Set up by seatlink init, no bot yet: say where things stand, in plain words.
    io.say("");
    io.say("Your bots");
    if (opts.offline) {
      fail({ what: "No bot is set up yet.", todo: "Run seatlink doctor without --offline to see whether mupot has approved your bots.", who: "you" });
      return 1;
    }
    const headless = serveMode(cfg) === "launchd";
    const connect = headless ? "seatlink connect" : "seatlink connect --plugin";
    const res = await resolveGrantedSeats({ config: cfg, host: deps.hostName, fetchImpl: deps.fetchImpl ?? fetch, listBots: () => listBots(deps) });
    if (res.state === "waiting") {
      const w = waitingWordsFor(res.reason, res.code, res.approval, { keyFile: res.keyFile });
      if (res.retry) w.todo += ` ${laterWords(headless)}`;
      fail(w);
    } else if (res.state === "approved" && !res.granted.length) {
      fail({ what: "mupot has approved this computer. Waiting for the approval of your bots, on the bot's page in mupot.", todo: laterWords(headless), who: "you" });
    } else if (res.state === "approved") {
      if (res.added.length) {
        if (headless) io.ok(`Approved, and found by name: ${res.added.join(", ")}. The background service wakes them by itself. To save them in your config as well: seatlink connect.`);
        else fail({ what: `Approved, and found by name: ${res.added.join(", ")}, but not in your config yet.`, todo: "Run seatlink connect --plugin to save them: in Orca plugin mode seatlink does not pick up bots by itself.", who: "you" });
      }
      for (const a of res.ambiguous) {
        if (a.boundConflict) {
          const botLabel = a.choices[0]?.name ? ` "${a.choices[0].name}"` : "";
          fail({
            what: `mupot bound more than one agent to Orca bot${botLabel} (id "${a.boundConflict}"), so "${a.agent.name || a.agent.slug}" is not woken.`,
            todo: "Ask your admin to fix the conflicting binding on mupot.",
            who: "your admin",
          });
        } else {
          fail({ what: a.labelMissing ? `mupot says "${a.agent.name || a.agent.slug}" runs as the Orca bot "${a.labelMissing}", but no bot here has that name.` : `More than one Orca bot could be "${a.agent.name || a.agent.slug}" (${a.choices.map((b) => b.name).join(", ")}).`, todo: "Run seatlink init to choose.", who: "you" });
        }
      }
      for (const a of res.unmatched) {
        fail(
          a.orca_bot_id_invalid
            ? { what: `mupot sent an invalid Orca bot id for "${a.name || a.slug}", so it is not woken.`, todo: "End the wake on the bot's page in mupot, then set it up again. If that does not help, ask an admin.", who: "the bot's owner" }
            : a.orca_bot_id
              ? { what: `mupot lets this computer wake "${a.name || a.slug}", but no Orca bot here has id "${a.orca_bot_id}".`, todo: `Restore the bot in Orca or re-approve it, then run ${connect}.`, who: "you" }
              : { what: `mupot lets this computer wake "${a.name || a.slug}", but no Orca bot here has that name.`, todo: `Create or rename the bot in Orca, then run ${connect}.`, who: "you" },
        );
      }
      if (!res.added.length && !res.ambiguous.length && !res.unmatched.length) fail({ what: "No bot is set up yet.", todo: `Run ${connect}.`, who: "you" });
    } else fail({ what: "No bot is set up yet.", todo: `Run ${connect}.`, who: "you" });
    io.say("");
    io.say(problems ? `${problems} thing${problems === 1 ? "" : "s"} need${problems === 1 ? "s" : ""} attention (marked ✗ above).` : "Everything seatlink can check looks right.");
    return problems ? 1 : 0;
  }
  if (!seats.length) {
    const hosts = [...new Set(cfg.fleets.map((f) => f.host).filter(Boolean))];
    fail({ what: `No bot in your config is set up for this computer ("${deps.hostName}")${hosts.length ? `; the config names ${hosts.join(", ")}` : ""}.`, todo: "Run: seatlink connect (it uses this computer's name).", who: "you" });
    return 1;
  }

  // The service
  const mode = serveMode(cfg);
  const svc = await serviceStatus(deps);
  // Who could wake bots here. Only wakers that certainly exist are counted as duplicates, and the
  // advice never asks to stop the last one.
  const others = await findOtherServers({ ...deps, ownPid: svc.owned ? svc.pid : null });
  const unsure = others.filter((o) => o.startsWith("seatlink could not"));
  const servers = others.filter((o) => !unsure.includes(o));
  const ownInstalled = svc.installed && svc.owned;
  // Only clean answers decide. Unknown: a busy or unreadable state, or stopped with an unknown
  // login setting. A waker: running, or stopped but enabled at login. Off: stopped and disabled.
  const ownUnknown = ownInstalled && (svc.state === "unknown" || (svc.state === "stopped" && svc.enabled === null));
  const ownService = ownInstalled && !ownUnknown && (svc.running || svc.enabled === true);
  const ownOff = ownInstalled && !ownUnknown && !ownService;
  if (ownUnknown) fail({ what: `The background service seatlink set up: its state is unknown (${svc.detail}).`, todo: "Look with `systemctl --user status mupot-seatlink.service` (macOS: `launchctl print gui/$(id -u)/com.mumega.mupot-seatlink`), then run seatlink doctor again.", who: "you" });
  const SWITCH = SWITCH_STEPS(c.file);
  if (mode === "launchd") {
    if (ownService && svc.running) io.ok(`Background service running (pid ${svc.pid ?? "?"}).`);
    else if (ownOff && servers.length !== 1) fail({ what: "The background service seatlink set up is present but off (disabled and stopped), so nothing wakes your bots.", todo: "Run: seatlink service install (it enables and starts it again)", who: "you" });
    else if (ownService) fail({ what: `The background service is installed but not running (${svc.detail}).`, todo: `Run: seatlink service restart. If it stops again, read ${path.join(stateDir, "seatlink.log")}.`, who: "you" });
    else if (ownUnknown) {
      // reported above
    } else if (svc.installed && !svc.owned) io.note(`${svc.file} was not set up by seatlink service install; doctor can't tell whether it runs. Its stream state is below.`);
    else if (servers.length === 1) io.note(`This computer is served by ${servers[0].replace(/^a /, "")}, which seatlink service install did not set up. That is fine: it is the only one, and seatlink leaves it alone.`);
    else if (!servers.length && !unsure.length) fail({ what: "The background service is not installed, so nothing wakes your bots.", todo: "Run: seatlink service install", who: "you" });
  } else {
    io.note(`The Orca plugin serves this computer (no "serve": "headless" in the config). Its live state is in Orca: run the command "Mupot Seatlink: status". To switch to the always-on background service (recommended: it keeps working while Orca's plugin is idle): ${SWITCH}`);
    if (ownOff) io.note("The background service seatlink set up is present but off (disabled and stopped): it does not wake anyone.");
    if (servers.length && !ownService) io.note(`Also running: ${servers.join("; ")}. If the seatlink plugin is enabled in Orca as well, each bot is woken twice: keep only one.`);
  }
  const wakers = [...(mode !== "launchd" && ownService ? ['the Orca plugin (the config has no "serve": "headless")'] : []), ...(ownService ? [`the background service seatlink set up (${svc.running ? "running" : "starts at login"})`] : []), ...servers];
  if (wakers.length >= 2) {
    fail({
      what: `Two seatlinks could serve this computer: ${wakers.join("; ")}.`,
      todo: mode !== "launchd" && ownService && !servers.length
        ? `Keep one. To keep the background service: ${SWITCH}. To keep the plugin: run \`seatlink service uninstall\` and the commands it prints.`
        : "Keep exactly one and stop the others yourself (seatlink leaves services it did not set up alone). Don't stop the last one, or nothing wakes your bots.",
      who: "you",
    });
  }
  if (unsure.length) fail({ what: `${unsure.join("; ")}.`, todo: "Check by hand that only one seatlink serves this computer, then run seatlink doctor again.", who: "you" });
  if (health && !health.fresh) io.note(`The service's last status is ${ago(health.ageMs)} old.`);

  // Orca
  const listed = await listBots(deps);
  if (!listed.ok) {
    fail(listed.reason === "orca_missing"
      ? { what: `The \`orca\` command was not found, so Seatlink cannot see your bots.${notOrca(listed.other)}`, todo: "Run `seatlink doctor` again in a terminal inside Orca, where `orca` works.", who: "you" }
      : { what: "Seatlink could not list your Orca bots, so it cannot wake them either.", todo: "Open the Orca app and check that `orca bot list` works.", who: "you" });
  }

  for (const { spec } of remembered) spec.bot_name = listed.ok ? listed.bots.find((b) => b.id === spec.bot_id)?.name : undefined;

  // Host identities: one signed ticket request each (unless --offline).
  const grants = new Map(); // agent -> { ok } | { reason }
  const hostFail = new Map(); // host key -> failure (already reported)
  const groups = new Map();
  for (const { spec, fleet } of seats) {
    const auth = seatAuth(spec, fleet);
    if (auth.error || auth.transport !== "channel") continue;
    const k = `${fleet.host_agent_id ?? ""}|${fleet.host_key_file ?? ""}`;
    if (!groups.has(k)) groups.set(k, { fleet, agents: [], specs: [] });
    groups.get(k).agents.push(spec.mupot_agent_id);
    groups.get(k).specs.push(spec);
  }
  for (const [k, g] of groups) {
    let h = g.fleet.host_agent_id;
    io.say("");
    io.say(`This computer's mupot identity${h && opts.verbose ? ` (host ${h})` : ""}`);
    const keyProblem = g.fleet.host_key_file ? keyFileProblem(g.fleet.host_key_file, { uid: deps.uid }) : "not set in the config";
    let failed = null;
    if (!cfg.mupot_tenant) failed = { what: "The config has no mupot workspace name (mupot_tenant).", todo: "Run seatlink connect.", who: "you" };
    else if (keyProblem) failed = { what: `This computer's key file ${g.fleet.host_key_file ?? ""} is ${keyProblem}.`, todo: keyProblem.startsWith("readable by others") ? `Run: chmod 600 ${g.fleet.host_key_file}` : "Run seatlink init to make a new key, then approve the computer again with the link it shows (without a link, your admin registers the new key).", who: "you" };
    if (failed) {
      fail(failed);
      hostFail.set(k, failed);
      continue;
    }
    io.ok(`Key file ${g.fleet.host_key_file} (private, mode 600).`);
    if (opts.offline) {
      io.note(h ? "Grants not checked (--offline)." : "Approval and grants not checked (--offline).");
      if (!h) hostFail.set(k, { offline: true });
      continue;
    }
    if (!h) {
      // No host id in the config: ask mupot which host agent holds this key.
      const r = await whoamiByKey({ api, tenant: cfg.mupot_tenant, key: loadHostKey(g.fleet.host_key_file), fetchImpl: deps.fetchImpl ?? fetch });
      if (!r.ok) {
        const hostKey = loadHostKey(g.fleet.host_key_file);
        // Not enrolled yet: ask for an approval link (the same open request comes back each time).
        // The bots are the ones this key serves (the seats of this group); Orca unreadable: nothing is sent.
        const approval = r.reason === "not_enrolled"
          ? await requestApproval({ api, tenant: cfg.mupot_tenant, key: hostKey, computer: deps.hostName, bots: approvalBotSpecs({ seats: g.specs, listed }), fetchImpl: deps.fetchImpl ?? fetch }).catch(() => null)
          : null;
        const words = waitingWordsFor(r.reason, publicKeyX(g.fleet.host_key_file), approval, { keyFile: g.fleet.host_key_file });
        if (r.retry) words.todo += " Seatlink keeps checking by itself.";
        fail(words);
        hostFail.set(k, words);
        continue;
      }
      h = r.hostAgentId;
      io.ok(`mupot has approved this computer${opts.verbose ? ` (host ${h})` : ""}.`);
    }
    const agents = [...new Set(g.agents)];
    const t = await mintHostTicket({ api, tenant: cfg.mupot_tenant, hostAgentId: h, key: loadHostKey(g.fleet.host_key_file), agents, fetchImpl: deps.fetchImpl ?? fetch });
    // "not_granted" does not say whether this computer or its bots are meant: whoami does.
    const turnedAway = t.ok ? t.refused.some((r) => r.reason === "not_granted") : t.reason === "not_granted";
    const who = turnedAway ? await whoamiByKey({ api, tenant: cfg.mupot_tenant, key: loadHostKey(g.fleet.host_key_file), fetchImpl: deps.fetchImpl ?? fetch }) : null;
    if (!t.ok && !who?.ok) {
      const retry = t.retry || who?.reason === "transport";
      const words = HOST_WORDS[t.reason]?.(h, publicKeyX(g.fleet.host_key_file), opts.verbose) ?? (retry ? { what: `Could not reach mupot (${t.retry ? t.reason : who.reason}).`, todo: "Check your internet connection and the mupot address, then run seatlink doctor again.", who: "you" } : { what: `mupot refused this computer (${t.reason}).`, todo: "Ask your admin, and include this line.", who: "your admin" });
      fail(words);
      hostFail.set(k, words);
      continue;
    }
    io.ok("mupot accepts this computer's key.");
    const answers = t.ok ? [...t.agents.map((agent) => ({ agent })), ...t.refused] : agents.map((agent) => ({ agent, reason: "not_granted" }));
    const ids = (list) => new Set((list ?? []).map((a) => String(a.agent_id).toLowerCase()));
    const stopped = ids(who?.ok ? who.stopped : null);
    const allowed = ids(who?.ok ? who.granted : null);
    for (const { agent, reason } of answers) {
      const a = String(agent).toLowerCase();
      grants.set(agent, !reason ? { ok: true } : stopped.has(a) ? { reason, ended: true } : { reason, listed: allowed.has(a) });
    }
  }

  const serving = mode === "launchd" && svc.installed && svc.running;
  const reload = grantReloadEnabled(cfg);
  const within = reload ? "ten" : "five";
  // Allowed in mupot a moment ago and in no seat yet. Asked only while a bot here has no seat.
  const managedKey = `${managed?.host_agent_id ?? ""}|${managed?.host_key_file ?? ""}`;
  const off = switchedOffBotIds(cfg, deps.hostName);
  const noSeat = listed.ok && listed.bots.some((b) => !b.paused && !off.has(b.id) && !seats.some(({ spec }) => spec.bot_id === b.id));
  if (noSeat && managed?.host_key_file && !opts.offline && !hostFail.has(managedKey)) {
    const more = await resolveGrantedSeats({ config: cfg, host: deps.hostName, fetchImpl: deps.fetchImpl ?? fetch, listBots: async () => listed, explicit: reload }).catch(() => null);
    // That question may have asked mupot for an approval of this computer: its link and code are shown.
    if (more?.state === "waiting") {
      io.say("");
      fail(waitingWordsFor(more.reason, more.code, more.approval, { keyFile: more.keyFile }));
    }
    const running = new Set(remembered.map(({ spec }) => spec.bot_name));
    const added = more?.state === "approved" ? more.added.filter((n) => !running.has(n)) : [];
    if (added.length) {
      io.say("");
      const names = added.map((n) => `"${n}"`).join(", ");
      const is = added.length === 1 ? "is" : "are";
      const it = added.length === 1 ? "it" : "them";
      if (mode !== "launchd") fail({ what: `${names} ${is} allowed in mupot and not woken yet.`, todo: "Run seatlink connect --plugin.", who: "you" });
      else if (!serving) io.note(`${names} ${is} allowed in mupot and not woken yet: the background service starts ${it} within ${within} minutes once it runs.`);
      else if (health?.fresh) io.note(`${names} ${is} allowed in mupot and not woken yet: the background service starts ${it} within ${within} minutes.`);
      else io.note(`${names} ${is} allowed in mupot and not in your config. The background service wakes such bots too, and has sent no fresh report about ${it}.`);
    }
  }
  if (mode === "launchd" && managed && !health?.fresh) {
    io.say("");
    io.note("The background service also wakes bots that are not in your config file. It has sent no fresh report, so none of those are listed below.");
  }

  // Per bot
  const receipts = lastReceipts(path.join(stateDir, "receipts.jsonl"));
  const healthSeats = new Map((health?.fresh ? health.snapshot.seats : []).map((s) => [s.seat, s]));
  for (const { spec, fleet } of seats) {
    const label = spec.bot_name ?? spec.seat;
    io.say("");
    io.say(`Bot "${label}"${opts.verbose ? ` — mupot agent ${spec.mupot_agent_id}` : ""}${fleet.mode === "live" ? "" : " (watch only: it is never woken)"}`);
    // Orca
    const target = spec.delivery_kind === "bot" || spec.delivery_kind === "mail" ? mailTarget(spec) : null;
    if (target && !target.ok) fail({ what: `Its config entry is incomplete (${target.reason}).`, todo: "Run seatlink init again for this bot.", who: "you" });
    else if (target?.botOn) io.note(`Lives on the remote Orca "${target.botOn}"; not checked from here.`);
    else if (spec.delivery_kind === "bot" && listed.ok) {
      const b = listed.bots.find((x) => x.id === spec.bot_id);
      if (!b) fail({ what: `Orca has no bot with id ${spec.bot_id} on this computer.`, todo: "Was it deleted or re-created? Run seatlink init and pick it again.", who: "you" });
      else if (b.paused) fail({ what: `Orca bot ${b.name} is paused, so a wake waits.`, todo: "Unpause it in Orca.", who: "you" });
      else io.ok(`Orca knows this bot (${b.name}).`);
    } else if (spec.delivery_kind === "mail") io.note(`Wakes the Orca chat ${spec.mail_to}; not checked from here.`);
    else if (!spec.delivery_kind) io.note("A terminal seat (bin/fleet); its pane is checked by the service, not here.");
    // Sign-in
    const auth = seatAuth(spec, fleet);
    if (auth.error) fail({ what: `Its auth settings are not valid (${auth.error}).`, todo: "Run seatlink init again for this bot.", who: "you" });
    else if (auth.mode === "oauth-harness") io.note(`Signed in to mupot: the bot keeps its own sign-in, so seatlink cannot see it. To check, ask the bot: "call mupot boot_context". It should name ${opts.verbose ? `agent ${spec.mupot_agent_id}` : "this bot's own agent (seatlink doctor --verbose shows its id)"}.`);
    else io.note("Uses a token file (old bearer mode); seatlink checks it when the service starts.");
    // Granted
    const gk = `${fleet.host_agent_id ?? ""}|${fleet.host_key_file ?? ""}`;
    if (auth.transport === "channel" && !auth.error) {
      const g = grants.get(spec.mupot_agent_id);
      if (hostFail.get(gk)?.offline) io.note("Granted: not checked (--offline).");
      else if (hostFail.has(gk)) io.note("Granted: not known until mupot approves this computer (above).");
      else if (opts.offline) io.note("Granted: not checked (--offline).");
      else if (g?.ok) io.ok("Granted: mupot lets this computer hear about its mail.");
      else if (g?.ended) fail(ENDED_WORDS);
      else if (g?.listed && g.reason === "not_granted") fail({ what: "mupot lists this bot for this computer, and its channel turned it away just now.", todo: serving && managed && !reload ? RETRY_WORDS : "Run seatlink doctor again in a minute.", who: "you" });
      else fail(GRANT_WORDS[g?.reason] ?? { what: `mupot did not grant it (${g?.reason ?? "no answer"}).`, todo: "Ask your admin, and include this line.", who: "your admin" });
    }
    // Stream
    const hs = healthSeats.get(spec.seat);
    const justStarted = health?.fresh && now() - Date.parse(health.snapshot.started_at) < 30_000;
    if (hs?.transport === "pending" && justStarted) io.note("Stream: just started, the connection is being made; look again in half a minute.");
    else if (hs?.transport === "open") io.ok("Stream open: the service is listening for its mail.");
    // Allowed now, turned away earlier: the service's own loop tries such a seat again.
    // Ended on the open stream: the service starts it at the next look that lists it.
    else if (serving && managed && holds(fleet) && !reload && /^refused:revoked:/.test(hs?.transport ?? "") && grants.get(spec.mupot_agent_id)?.ok) io.note("Stream: allowed in mupot again; the background service starts it within five minutes.");
    else if (serving && managed && holds(fleet) && AWAY.test(hs?.transport ?? "") && (grants.get(spec.mupot_agent_id)?.ok || grants.get(spec.mupot_agent_id)?.listed)) {
      if (reload) io.note("Stream: allowed in mupot again; the background service starts it within ten minutes.");
      else fail({ what: `Stream not open (${hs.transport}), though mupot lists this bot for this computer now.`, todo: RETRY_WORDS, who: "you" });
    }
    else if (hs?.transport?.startsWith("waiting:")) io.note("Stream: the service waits for mupot to approve this computer, and connects by itself then.");
    else if (hs) fail({ what: `Stream not open (${hs.transport}).`, todo: hs.transport?.startsWith("refused:") ? "Fix the grant or identity problem above; then run: seatlink service restart" : `It reconnects by itself. If this stays, read ${path.join(stateDir, "seatlink.log")}.`, who: "you" });
    else if (mode === "launchd" && !(svc.installed && svc.running)) io.note("Stream: closed while the background service is not running (see above).");
    else if (mode === "launchd") fail({ what: "Stream: the background service has not reported this bot.", todo: `Run seatlink service restart, wait a minute, and run seatlink doctor again. Details: ${path.join(stateDir, "seatlink.log")}.`, who: "you" });
    else io.note("Stream: not visible here (the Orca plugin serves).");
    // Last wake
    const r = receipts.get(spec.mupot_agent_id);
    if (r?.notified?.at) io.ok(`Last wake: ${r.notified.at} (${ago(now() - Date.parse(r.notified.at))}).`);
    else if (r?.hinted?.at) io.note(`No wake yet; last mail news from mupot ${ago(now() - Date.parse(r.hinted.at))}.`);
    else io.note("No wake yet. Prove one with: seatlink doctor --self-test " + (spec.bot_name ?? spec.seat));
  }

  sayUsage(cfg, { io, deps, mode, health });

  io.say("");
  if (problems) io.say(`${problems} thing${problems === 1 ? "" : "s"} need${problems === 1 ? "s" : ""} attention (marked ✗ above).`);
  else io.say("Everything seatlink can check looks right.");
  if (opts.selfTest) {
    if (!problems) return selfTest(opts, deps, { cfg, seats, api, stateDir, now });
    io.say("Self-test skipped: fix the ✗ above first, then run it again.");
  }
  return problems ? 1 : 0;
}

// Usage reports. Notes only: what is wrong here keeps no bot from being woken, so it is not counted.
function sayUsage(cfg, { io, deps, mode, health }) {
  if (cfg.usage_report === undefined || cfg.usage_report === false) return;
  io.say("");
  io.say("Usage reports");
  if (cfg.usage_report !== true) return io.note('Off: "usage_report" in your config has to be exactly true (no quotes).');
  // A background service runs on a config without "serve" too, and sends them. The plugin's status
  // file has no `usage`, so one that has it says such a service is here.
  const reported = health?.fresh && health.snapshot.role === "headless" && health.snapshot.usage;
  if (mode !== "launchd" && !reported) return io.note('On, but only the background service sends them, never the Orca plugin. Your config has no "serve": "headless", and no background service has reported about them here in the last minutes.');
  const file = signingFleet(cfg, deps.hostName)?.host_key_file;
  if (!file || keyFileProblem(file, { uid: deps.uid })) return io.note(`On, but ${usageWords("no_host_key")}`);
  const u = health?.fresh ? health.snapshot.usage : null;
  if (!u) return io.note("On. The background service has not reported about them yet: it reads the setting when it starts (seatlink service restart).");
  const last = Date.parse(u.sent_at);
  const line = `On: ${usageWords(u.state, plain(u.reason ?? "", 40))}${Number.isFinite(last) ? ` Last one taken by mupot ${ago((deps.now ?? Date.now)() - last)}.` : ""}`;
  return u.state === "ok" ? io.ok(line) : io.note(line);
}

const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Wait for the receipts that prove one wake: `hinted` (mupot told seatlink) then `notified`
// (Orca accepted the wake) — or `observed` for a watch-only seat.
export async function selfTest(opts, deps, { cfg, seats, api, stateDir, now }) {
  const { io } = deps;
  const sleep = deps.sleep ?? defaultSleep;
  const want = String(opts.selfTest).toLowerCase();
  const hit = seats.find(({ spec }) => spec.seat.toLowerCase() === want || String(spec.bot_name ?? "").toLowerCase() === want);
  io.say("");
  io.say(`Self-test: ${opts.selfTest}`);
  if (!hit) {
    io.fail({ what: `No bot or seat "${opts.selfTest}" in your config for this computer.`, todo: `Use one of: ${seats.map(({ spec }) => spec.bot_name ?? spec.seat).join(", ")}.`, who: "you" });
    return 1;
  }
  const { spec } = hit;
  const agent = spec.mupot_agent_id;
  const t0 = now();
  const timeoutMs = Math.max(30, Number(opts.timeout) || 180) * 1000;
  let msgId = null;
  if (opts.tokenFile) {
    const nonce = crypto.randomBytes(6).toString("hex");
    const r = await sendMupotMessage({ api, tokenFile: opts.tokenFile, to: agent, body: `seatlink self-test ${nonce}: this checks that new mail wakes you. No reply needed.`, requestId: `seatlink-self-test:${nonce}`, fetchImpl: deps.fetchImpl });
    if (!r.ok) {
      io.fail({ what: `Could not send the test mail (${r.reason}).`, todo: "Check the token file (it must belong to an agent that may mail this bot), or leave out --token-file and send the test mail yourself.", who: "you" });
      return 1;
    }
    msgId = r.data.id;
    io.ok(`Sent a test mail to ${spec.bot_name ?? spec.seat} (message ${msgId}).`);
  } else {
    io.say(`  Now send one mupot message to agent ${agent} (${spec.bot_name ?? spec.seat}), from any mupot`);
    io.say(`  sign-in you have. For example, ask another bot: "send mupot agent ${agent} the text: seatlink self-test".`);
  }
  io.say(`  Waiting up to ${Math.round(timeoutMs / 1000)} s...`);
  const file = path.join(stateDir, "receipts.jsonl");
  let hinted = null;
  while (now() - t0 < timeoutMs) {
    const rows = readNewReceipts(file, t0, agent);
    hinted ??= rows.find((r) => r.kind === "hinted" && (!msgId || r.id === msgId)) ?? null;
    if (hinted) {
      // Only a wake whose batch holds THIS mail counts (its id, or its seq inside the batch range).
      const covers = (r) => (Array.isArray(r.ids) && r.ids.includes(hinted.id)) || (Number.isFinite(r.min_seq) && Number.isFinite(r.max_seq) && r.min_seq <= hinted.seq && hinted.seq <= r.max_seq);
      const done = rows.find((r) => (r.kind === "notified" || r.kind === "observed") && Date.parse(r.at) >= Date.parse(hinted.at) && covers(r));
      if (done) {
        io.ok(`mupot told seatlink about the mail (seq ${hinted.seq}).`);
        if (done.kind === "observed") io.ok("Seatlink would have woken the bot, but this seat is watch only (\"mode\": \"observe\"). Set the fleet's mode to \"live\" to wake it.");
        else if (done.turn_started === true) io.ok(`Orca accepted the wake for ${spec.bot_name ?? spec.seat} and reports the turn started. Self-test passed.`);
        else io.ok(`Orca accepted the wake for ${spec.bot_name ?? spec.seat} (the notice covering this mail). Self-test passed. Seatlink sees Orca's acceptance, not the turn itself: the bot's chat shows it start.`);
        return 0;
      }
    }
    await sleep(2000);
  }
  if (!hinted) {
    io.fail({ what: `mupot did not tell seatlink about new mail for ${agent} within ${Math.round(timeoutMs / 1000)} s.`, todo: "Check that the message went to exactly that agent id, and that doctor above says Granted and Stream open. Then try again.", who: "you (or your admin, if it is not granted)" });
  } else {
    io.fail({ what: "Seatlink heard about the mail, but Orca did not accept the wake in time.", todo: `Is the Orca app open and the bot not paused? A bot woken in the last minute waits up to a minute before the next wake. Details: ${path.join(stateDir, "seatlink.log")}.`, who: "you" });
  }
  return 1;
}

function readNewReceipts(file, since, agent) {
  let text = "";
  try {
    const st = fs.statSync(file);
    const len = Math.min(st.size, 512 * 1024);
    const fd = fs.openSync(file, "r");
    try {
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, st.size - len);
      text = buf.toString("utf8");
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return [];
  }
  const out = [];
  for (const line of text.split("\n")) {
    if (!line.startsWith("{")) continue;
    try {
      const r = JSON.parse(line);
      if (r.agent === agent && Date.parse(r.at) >= since) out.push(r);
    } catch {
      // a partial last line
    }
  }
  return out;
}
