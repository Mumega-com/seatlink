// What `seatlink doctor` says when mupot turns something away, and about bots the service wakes
// that are not in the config file. A fake mupot and Orca; no network.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { main as cliMain } from "../lib/setup/cli.mjs";
import { makeTestIo } from "../lib/setup/io.mjs";
import { world, fakeRun, grant, seat, bot, aid } from "./fixtures/computer.mjs";

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const stopOf = (n) => ({ agent_id: aid(n), stopped_at: "2026-01-01T00:00:00Z", orca_bot_id: null });
const row = (name, n, transport) => ({ seat: name.toLowerCase(), fleet: "f", agent_id: aid(n), delivery_kind: "bot", bot: `bot-${name.toLowerCase()}`, mode: "live", transport });
const RETRY = "The service tries again by itself within the hour. At once: seatlink service restart";
const ENDED = "Somebody ended its waking.";
const WAY = "To have it woken again: open its page in mupot, press Set up wake, then Confirm.";

// `health`: the rows of a fresh report, or null. `ticket`: what the ticket door answers instead.
async function doctor(w, { health = null, ticket = null, age = 0, args = [] } = {}) {
  const run = fakeRun(w);
  await run("systemctl", ["--user", "restart", "mupot-seatlink.service"]);
  fs.mkdirSync(path.join(w.home, ".config/systemd/user"), { recursive: true });
  fs.writeFileSync(path.join(w.home, ".config/systemd/user/mupot-seatlink.service"), "# seatlink-managed-by: seatlink service install\n");
  const state = path.join(w.home, "state");
  fs.mkdirSync(state, { recursive: true });
  if (health) fs.writeFileSync(path.join(state, "service-status.json"), JSON.stringify({ at: new Date(Date.now() - age).toISOString(), seats: health }));
  const asked = [];
  const io = makeTestIo();
  const fetchImpl = async (url, init) => {
    asked.push(String(url).split("/").at(-1));
    if (ticket && String(url).endsWith("/ticket")) return ticket();
    return w.fetchImpl(url, init);
  };
  const code = await cliMain(["doctor", ...args], { io, home: w.home, env: { HOME: w.home }, siblingConfig: "/nonexistent/x", platform: "linux", uid: process.getuid(), hostName: "example-host", orcaCli: "/usr/bin/orca", node: "/usr/bin/node", pluginDir: path.join(import.meta.dirname, ".."), stateDir: state, run, fetchImpl });
  return { code, text: io.text(), asked };
}

const refusedAll = () => json(403, { error: "not_granted" });

test("the whole ticket is not_granted and mupot knows this computer: each bot gets its own words", async () => {
  const w = world({ bots: [bot("Alpha"), bot("Beta")], granted: [grant("Beta", 2)], stopped: [stopOf(1)], fleets: (w) => [w.managed([seat("Alpha", 1)])] });
  const r = await doctor(w, { ticket: refusedAll, health: [row("Alpha", 1, "refused:not_granted"), row("Beta", 2, "open")] });
  assert.match(r.text, /✓ mupot accepts this computer's key\./);
  assert.ok(r.text.includes(`✗ ${ENDED}`) && r.text.includes(WAY), r.text);
  assert.doesNotMatch(r.text, /refused this computer|Ask your admin/);
});

test("the whole ticket is not_granted and mupot lists the bot: it is said, with what the service does", async () => {
  const w = world({ bots: [bot("Alpha")], granted: [grant("Alpha", 1)], fleets: (w) => [w.managed([seat("Alpha", 1)])] });
  const r = await doctor(w, { ticket: refusedAll, health: [row("Alpha", 1, "refused:not_granted")] });
  assert.match(r.text, /✓ mupot accepts this computer's key\./);
  assert.match(r.text, /✗ mupot lists this bot for this computer, and its channel turned it away just now\./);
  assert.ok(r.text.includes(RETRY), r.text);
  assert.doesNotMatch(r.text, /refused this computer|looks right/);
  assert.equal(r.code, 1);
});

test("whoami refuses too: the words about the computer stand", async () => {
  const w = world({ bots: [bot("Alpha")], granted: [], enrolled: false, fleets: (w) => [w.managed([seat("Alpha", 1)])] });
  const r = await doctor(w, { ticket: refusedAll });
  assert.match(r.text, /✗ mupot refused this computer \(not_granted\)\.\n\s+What to do: Ask your admin/);
  assert.doesNotMatch(r.text, /accepts this computer's key/);
});

test("turned away earlier and allowed now: doctor says the service tries again, and does not call it right", async () => {
  for (const transport of ["refused:not_granted", "refused:grant_revoked", "refused:paused"]) {
    const w = world({ bots: [bot("Alpha")], granted: [grant("Alpha", 1)], fleets: (w) => [w.managed([seat("Alpha", 1)])] });
    const r = await doctor(w, { health: [row("Alpha", 1, transport)] });
    assert.ok(r.text.includes(`✗ Stream not open (${transport}), though mupot lists this bot for this computer now.`), r.text);
    assert.ok(r.text.includes(RETRY), r.text);
    assert.doesNotMatch(r.text, /within five minutes|looks right/);
    assert.equal(r.code, 1);
  }
});

test("a bot the service wakes from memory stands there like any other, and is not called unwoken", async () => {
  const w = world({ bots: [bot("Alpha"), bot("Beta")], granted: [grant("Alpha", 1), grant("Beta", 2)], fleets: (w) => [w.managed([seat("Alpha", 1)])] });
  const r = await doctor(w, { health: [row("Alpha", 1, "open"), row("Beta", 2, "open")] });
  assert.match(r.text, /Bot "Beta"\n\s+✓ Orca knows this bot \(Beta\)[\s\S]*✓ Granted[\s\S]*✓ Stream open[\s\S]*No wake yet/);
  assert.doesNotMatch(r.text, /not woken|fresh report/);
  assert.equal(r.code, 0, r.text);
});

test("no fresh report: nothing is made up about bots outside the file, and one line says so", async () => {
  for (const o of [{}, { health: [row("Alpha", 1, "open"), row("Beta", 2, "open")], age: 10 * 60_000 }]) {
    const w = world({ bots: [bot("Alpha"), bot("Beta")], granted: [grant("Alpha", 1), grant("Beta", 2)], fleets: (w) => [w.managed([seat("Alpha", 1)])] });
    const r = await doctor(w, o);
    assert.equal(r.text.split("also wakes bots that are not in your config file").length - 1, 1, r.text);
    assert.doesNotMatch(r.text, /Bot "Beta"|not woken yet/);
    assert.match(r.text, /"Beta" is allowed in mupot and not in your config\./);
  }
});

test("a computer doctor asks an approval for is shown the link and the code", async () => {
  const hand = (w) => ({ name: "hand", host: "example-host", host_agent_id: "22222222-2222-4333-8444-555555555555", host_key_file: path.join(w.home, "hand.jwk"), mode: "live", transport: "channel", auth_mode: "oauth-harness", seats: [seat("Alpha", 1)] });
  const w = world({ bots: [bot("Alpha"), bot("Beta")], granted: [], enrolled: false, fleets: (w) => [hand(w), w.managed([], { host_agent_id: undefined })] });
  fs.copyFileSync(w.keyFile, path.join(w.home, "hand.jwk"));
  fs.chmodSync(path.join(w.home, "hand.jwk"), 0o600);
  const r = await doctor(w);
  assert.equal(w.asked.length, 1, r.text);
  assert.ok(r.text.includes(w.openUrl), r.text);
  assert.match(r.text, /Code: \S+/);
});

test("with grant_reload the service is said to start a bot within ten minutes", async () => {
  const bound = (name, n) => grant(name, n, { orca_bot_id: `bot-${name.toLowerCase()}` });
  const w = world({ bots: [bot("Alpha"), bot("Beta")], granted: [bound("Alpha", 1), bound("Beta", 2)], extra: { grant_reload: true }, fleets: (w) => [w.managed([seat("Alpha", 1)])] });
  const r = await doctor(w, { health: [row("Alpha", 1, "refused:not_granted")] });
  assert.match(r.text, /"Beta" is allowed in mupot and not woken yet: the background service starts it within ten minutes\./);
  assert.match(r.text, /Stream: allowed in mupot again; the background service starts it within ten minutes\./);
  assert.doesNotMatch(r.text, /five minutes|within the hour/);
});
