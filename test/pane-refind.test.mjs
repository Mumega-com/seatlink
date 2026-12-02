// When a seat's registered pane is gone, disconnected or
// the inventory is partial/unknown, the plugin NEVER adopts another pane. It raises one deduped
// ALERT, sends nothing, keeps the mail pending and leaves the cursor and registry.json untouched.
// The operator repoints the seat. A returned registered pane resumes delivery.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Seat } from "../lib/seat.mjs";
import { makeRegistry } from "../lib/registry.mjs";
import { makeAlerter } from "../lib/alerts.mjs";
import { toHint } from "../lib/hints.mjs";
import { probeSeats } from "../lib/probe.mjs";

const TMP = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "pane-refind-"));
const spec = { seat: "bravo", harness: "codex", mupot_agent_id: "a9423609", mupot_token_file: "/nonexistent" };
const OLD = { fleet: "server", worktreeId: "r::/w/bravo-codex-OLD", handle: "term_old", tabId: "tab-old", leafId: "leaf-old", harness: "codex" };
const term = (o) => ({ connected: true, writable: true, ...o });
// A would-be replacement in the SAME worktree and harness: still never adopted.
const newPane = term({ handle: "term_new", worktreeId: OLD.worktreeId, worktreePath: "/w/bravo-codex-OLD", tabId: "tab-new", leafId: "leaf-new", agentIdentity: "codex" });
const deltaPane = term({ handle: "term_delta", worktreeId: "r::/w/delta-grok-1", worktreePath: "/w/delta-grok-1", tabId: "tab-l", leafId: "leaf-l", agentIdentity: "grok" });
const strangerCodex = term({ handle: "term_x", worktreeId: "r::/w/other-thing", worktreePath: "/w/other-thing", tabId: "tab-x", leafId: "leaf-x", agentIdentity: "codex" });

function world({ terminals, sendFails = (h) => h === "term_old" } = {}) {
  const file = path.join(TMP, `registry-${Math.random().toString(36).slice(2)}.json`);
  let listed = terminals;
  const sends = [];
  let lists = 0;
  const orca = {
    listTerminals: async () => { lists++; return listed; },
    isIdle: async () => true,
    sendPrompt: async (h, text) => {
      sends.push(h);
      if (sendFails(h)) throw Object.assign(new Error("orca terminal send: terminal_not_writable"), { code: "terminal_not_writable" });
      return { accepted: true, stages: ["turn_started"] };
    },
  };
  const registry = makeRegistry({ orca, file });
  registry.set("bravo", { ...OLD });
  registry.set("delta", { fleet: "server", worktreeId: deltaPane.worktreeId, handle: "term_delta", tabId: "tab-l", leafId: "leaf-l", harness: "grok" });
  let now = 5_000_000;
  const logs = [];
  const receipts = [];
  const cursors = {};
  const alerter = makeAlerter({ log: (l) => logs.push(l), env: {}, now: () => now });
  const seat = new Seat({
    spec, fleet: "server", live: true, orca, registry, receipt: (k, f) => receipts.push({ kind: k, ...f }),
    setCursor: (id, seq) => (cursors[id] = seq), log: (l) => logs.push(l), alert: alerter, clock: () => now, paneRefindMs: 60_000,
  });
  return { seat, registry, orca, sends, logs, receipts, cursors, setTerminals: (t) => (listed = t), lists: () => lists, advance: (ms) => (now += ms), file };
}
const mail = (seq) => toHint({ id: `m${seq}`, seq, from_agent: "alpha" });

test("registered pane gone, a perfect-looking replacement exists: NOT adopted, one ALERT, nothing sent to it, registry+cursor unchanged", async () => {
  const w = world({ terminals: [deltaPane, strangerCodex, newPane] });
  const before = fs.readFileSync(w.file, "utf8");
  w.seat.onStatus("done");
  w.seat.onHints([mail(10)]);
  await w.seat.chain;
  assert.deepEqual(w.sends, ["term_old"], "only the failed attempt on the dead handle; the replacement got nothing");
  assert.equal(w.logs.filter((l) => /^ALERT seat bravo: registered pane gone/.test(l)).length, 1, w.logs.join("\n"));
  assert.ok(w.logs.some((l) => /repoint the seat in registry\.json/.test(l)));
  assert.equal(fs.readFileSync(w.file, "utf8"), before, "registry.json is byte-identical: nothing rewrote it");
  assert.equal(w.registry.lookup("bravo").tabId, "tab-old");
  assert.equal(w.seat.queue.size, 1, "mail stays pending");
  assert.equal(w.cursors["a9423609"], undefined, "cursor not advanced");
});

test("no loop: inside the cooldown no inventory call, no send, no second alert; after it one more look, still one alert", async () => {
  const w = world({ terminals: [newPane, deltaPane] });
  w.seat.onStatus("done");
  w.seat.onHints([mail(11)]);
  await w.seat.chain;
  const lists = w.lists();
  w.seat.onHints([mail(12)]);
  w.seat.onStatus("done");
  await w.seat.chain;
  assert.deepEqual(w.sends, ["term_old"]);
  assert.equal(w.lists(), lists, "cooldown: no re-look spam");
  w.advance(61_000);
  w.seat.onStatus("done");
  await w.seat.chain;
  assert.ok(w.lists() > lists, "looks again after the cooldown");
  assert.deepEqual(w.sends, ["term_old"], "still never sends to the replacement");
  assert.equal(w.logs.filter((l) => l.startsWith("ALERT")).length, 1, "alert is deduped");
  assert.equal(w.registry.lookup("bravo").tabId, "tab-old");
});

test("an empty or unreadable inventory proves nothing: alert-only, no write, mail pending", async () => {
  const w = world({ terminals: [] });
  w.seat.onHints([mail(14)]);
  await w.seat.chain;
  assert.deepEqual(w.sends, ["term_old"]);
  assert.equal(w.registry.lookup("bravo").handle, "term_old");
  assert.equal(w.logs.filter((l) => /^ALERT seat bravo: registered pane unknown \(empty_inventory/.test(l)).length, 1, w.logs.join("\n"));
  assert.equal(w.seat.queue.size, 1);
});

test("PR #25 Codex P1 (registry.mjs:102): a partially malformed inventory never proves absence nor lets a sibling in", async () => {
  const w = world({ terminals: [{ handle: "", tabId: "x" }, null, newPane, deltaPane] });
  const r = await w.registry.refind("bravo");
  assert.deepEqual(r, { status: "unknown", reason: "malformed_inventory" });
  // and with the registered pane present among malformed records, it is not trusted from a partial list either
  const here = term({ handle: "term_old", worktreeId: OLD.worktreeId, tabId: "tab-old", leafId: "leaf-old", agentIdentity: "codex" });
  const w2 = world({ terminals: [here, { tabId: "x" }, newPane] });
  assert.equal((await w2.registry.refind("bravo")).status, "unknown");
  w.seat.onStatus("done");
  w.seat.onHints([mail(15)]);
  await w.seat.chain;
  assert.deepEqual(w.sends, ["term_old"], "no sibling send");
  assert.equal(w.registry.lookup("bravo").tabId, "tab-old");
});

test("a registered pane that exists but is disconnected does not fall through to a matching sibling: alert-only", async () => {
  const dead = term({ handle: "term_old", worktreeId: OLD.worktreeId, worktreePath: "/w/bravo-codex-OLD", tabId: "tab-old", leafId: "leaf-old", agentIdentity: "codex", writable: false, connected: false });
  const w = world({ terminals: [dead, newPane] });
  assert.equal((await w.registry.refind("bravo")).status, "unusable");
  w.seat.onStatus("done");
  w.seat.onHints([mail(16)]);
  await w.seat.chain;
  assert.ok(w.sends.every((h) => h === "term_old"), "the sibling never gets the notice");
  assert.ok(w.logs.some((l) => /^ALERT seat bravo: registered pane unusable/.test(l)), w.logs.join("\n"));
  assert.equal(w.registry.lookup("bravo").tabId, "tab-old");
});

test("a returned registered pane resumes delivery: paneLost and the alert clear, mail goes to the REGISTERED pane", async () => {
  const w = world({ terminals: [deltaPane] });
  w.seat.onStatus("done");
  w.seat.onHints([mail(17)]);
  await w.seat.chain;
  assert.equal(w.logs.filter((l) => l.startsWith("ALERT")).length, 1);
  w.orca.sendPrompt = async (h) => { w.sends.push(h); return { accepted: true, stages: ["turn_started"] }; };
  w.setTerminals([deltaPane, term({ handle: "term_old2", worktreeId: OLD.worktreeId, tabId: "tab-old", leafId: "leaf-old", agentIdentity: "codex" })]);
  w.advance(61_000);
  w.seat.onStatus("done");
  await w.seat.chain;
  assert.equal(w.sends.at(-1), "term_old2", "refreshed handle of the registered pane");
  assert.equal(w.cursors["a9423609"], 17);
  assert.equal(w.seat.paneLost, null);
  assert.equal(w.registry.lookup("bravo").tabId, "tab-old");
});

test("headless probe: a dead pane is observed (not adopted, not probed in a loop); registry unchanged", async () => {
  const w = world({ terminals: [newPane, deltaPane], sendFails: (h) => h === "term_old" });
  const svc = {
    seats: new Map([["bravo", w.seat]]),
    status: () => [{ seat: "bravo", pending: w.seat.queue.size, mode: "live", deliveries: w.seat.deliveries }],
    onAgentStatus: () => {},
  };
  w.seat.queue.add(mail(20));
  w.orca.isIdle = async (h) => { if (h === "term_old") throw new Error("terminal not found"); return true; };
  await probeSeats({ service: svc, registry: w.registry, orca: w.orca, log: (l) => w.logs.push(l) });
  assert.equal(w.registry.lookup("bravo").handle, "term_old", "never re-pointed");
  assert.deepEqual(w.sends, [], "the probe itself never sends");
  assert.ok(w.logs.some((l) => /^ALERT seat bravo: registered pane gone/.test(l)), w.logs.join("\n"));
});
