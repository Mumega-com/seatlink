// No pane is ever adopted; a lost pane is alert-only. Also covers the stall/backoff/watchdog/
// startup-retry findings from an adversarial review.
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
import { openInboxStream } from "../lib/mupot.mjs";
import { createSeatlink } from "../lib/service.mjs";
import { makeOrca } from "../lib/orca.mjs";
process.umask(0o077); // token files must not be group/world readable (readToken refuses them)

const TMP = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "refind2-"));
const R = "1a15::/home/me/work/site/";
const M = "3e4e::/home/me/work/app/";
const T = (id, wt, ai, x = {}) => ({ handle: `term_${id}`, tabId: `t${id}`, leafId: `l${id}`, worktreeId: wt, worktreePath: wt.split("::")[1], agentIdentity: ai, writable: true, connected: true, ...x });
const mail = (seq) => toHint({ id: `m${seq}`, seq, from_agent: "alpha" });

function world({ seats, terminals, spec = { seat: "bravo", mupot_agent_id: "u", harness: "codex" }, sendFails = () => false, sendResult = { accepted: true } }) {
  const file = path.join(TMP, `reg-${Math.random().toString(36).slice(2)}.json`);
  const orca = { terms: terminals, listTerminals: async () => { orca.lists++; return orca.terms; }, lists: 0, isIdle: async () => true, sends: [], idleCalls: 0 };
  orca.sendPrompt = async (h) => {
    orca.sends.push(h);
    if (sendFails(h)) throw new Error("terminal_not_found");
    return sendResult;
  };
  const registry = makeRegistry({ orca, file });
  for (const [k, v] of Object.entries(seats)) registry.set(k, v);
  let now = 5_000_000;
  const logs = [];
  const cursors = {};
  const alerter = makeAlerter({ log: (l) => logs.push(l), env: {}, now: () => now });
  const seat = new Seat({ spec, fleet: "server", live: true, orca, registry, receipt: () => {}, setCursor: (a, s) => (cursors[a] = s), log: (l) => logs.push(l), alert: alerter, clock: () => now, paneRefindMs: 60_000 });
  return { seat, registry, orca, logs, cursors, alerter, advance: (ms) => (now += ms) };
}
const ATH = { fleet: "server", worktreeId: R + "bravo-codex", tabId: "tA", leafId: "lA", harness: "codex", handle: "term_A" };

// ---- the four adversarial repro cases, now refusals -------------------------------------------

test("A: a codex pane in ANOTHER REPO's bravo-named worktree is refused: no send, cursor not advanced, ALERT", async () => {
  const w = world({ seats: { bravo: ATH }, terminals: [T("W", M + "bravo-rebase", "codex")], sendFails: (h) => h === "term_A" });
  w.seat.status = "idle";
  w.seat.onHints([mail(5)]);
  await w.seat.chain;
  assert.deepEqual(w.orca.sends, ["term_A"], "only the failed attempt on the dead handle; the stranger got nothing");
  assert.equal(w.cursors.u, undefined);
  assert.equal(w.registry.lookup("bravo").handle, "term_A");
  assert.ok(w.logs.some((l) => /^ALERT seat bravo: registered pane gone/.test(l)), w.logs.join("\n"));
  assert.equal(w.seat.queue.size, 1);
});

test("B: a pi pane in a NAME-SUBSTRING / nested worktree (charlie-support-tools) is refused for charlie registered in the site worktree", async () => {
  const charlie = { fleet: "server", worktreeId: "1a15::/home/me/work/site", tabId: "tR", leafId: "lR", harness: "pi", handle: "term_R" };
  const w = world({ seats: { charlie }, spec: { seat: "charlie", harness: "pi", mupot_agent_id: "r" }, terminals: [T("S", R + "charlie-support-tools", "pi"), T("N", R + "site-2", "pi")] });
  const r = await w.registry.refind("charlie", w.seat.spec);
  assert.equal(r.status, "gone");
  assert.equal(w.registry.lookup("charlie").tabId, "tR");
  assert.equal(w.registry.lookup("charlie").handle, "term_R");
});

test("C: the registered pane present but connected:false does NOT fall through to a sibling; alert, nothing sent", async () => {
  const w = world({
    seats: { bravo: ATH },
    terminals: [T("A", R + "bravo-codex", "codex", { connected: false }), T("W", R + "bravo-codex", "codex", { tabId: "tW", leafId: "lW" })],
    sendFails: (h) => h === "term_A",
  });
  w.seat.status = "idle";
  w.seat.onHints([mail(5)]);
  await w.seat.chain;
  assert.ok(w.orca.sends.every((h) => h === "term_A"), `the sibling in the SAME worktree is never sent to: ${w.orca.sends}`);
  assert.ok(w.logs.some((l) => /^ALERT seat bravo: registered pane unusable/.test(l)), w.logs.join("\n"));
  assert.equal(w.registry.lookup("bravo").tabId, "tA");
});

test("D: pane_match / worktree_match in the spec are ignored: the registered pane's absence is 'gone', never a re-point", async () => {
  const mk = () => world({ seats: { bravo: ATH }, terminals: [T("Z", R + "unrelated", "codex"), T("Y", R + "bravo-codex", "codex", { tabId: "tY", leafId: "lY" })] });
  for (const spec of [{}, { pane_match: { worktree_path: R.split("::")[1] + "bravo-codex", harness: "codex" } }, { worktree_match: "bravo" }]) {
    const w = mk();
    const r = await w.registry.refind("bravo", spec);
    assert.equal(r.status, "gone", JSON.stringify(spec));
    assert.equal(w.registry.lookup("bravo").tabId, "tA", JSON.stringify(spec));
  }
});

test("refind never writes tab/leaf: even a lone perfect sibling leaves the registry byte-identical", async () => {
  const w = world({ seats: { bravo: ATH }, terminals: [T("Y", R + "bravo-codex", "codex", { tabId: "tY", leafId: "lY" })] });
  const reg = path.join(TMP, fs.readdirSync(TMP).filter((f) => f.startsWith("reg-")).map((f) => [f, fs.statSync(path.join(TMP, f)).mtimeMs]).sort((x, y) => y[1] - x[1])[0][0]);
  const before = fs.readFileSync(reg, "utf8");
  assert.equal((await w.registry.refind("bravo")).status, "gone");
  assert.equal(fs.readFileSync(reg, "utf8"), before);
});

test("live registered pane: refind says live and refreshes a stale handle", async () => {
  const w = world({ seats: { bravo: ATH }, terminals: [T("A", R + "bravo-codex", "codex", { handle: "term_A2", tabId: "tA", leafId: "lA" })] });
  const r = await w.registry.refind("bravo", {});
  assert.equal(r.status, "live");
  assert.equal(w.registry.lookup("bravo").handle, "term_A2");
});

test("pane returns: paneLost clears, the alert clears, and delivery resumes after the cooldown", async () => {
  const w = world({ seats: { bravo: ATH }, terminals: [T("K", R + "alpha", "claude")], sendFails: () => false });
  let alive = false;
  w.orca.sendPrompt = async (h) => { w.orca.sends.push(h); if (!alive) throw new Error("terminal_not_found"); return { accepted: true }; };
  w.seat.status = "idle";
  w.seat.onHints([mail(5)]);
  await w.seat.chain;
  assert.ok(w.seat.paneLost, "pane lost");
  assert.ok(w.alerter.isOpen("pane-lost:bravo"));
  alive = true;
  w.orca.terms = [T("A", R + "bravo-codex", "codex", { tabId: "tA", leafId: "lA" })];
  const sends = w.orca.sends.length;
  w.seat.onStatus("done");
  await w.seat.chain;
  assert.equal(w.orca.sends.length, sends, "inside the cooldown nothing is sent");
  w.advance(61_000);
  w.seat.onStatus("done");
  await w.seat.chain;
  assert.equal(w.seat.paneLost, null);
  assert.equal(w.alerter.isOpen("pane-lost:bravo"), false, "alert episode cleared");
  assert.equal(w.cursors.u, 5, "mail delivered");
  assert.equal(w.seat.queue.size, 0);
});

test("a launcher repoint clears paneLost AND the pane-lost alert", async () => {
  const w = world({ seats: { bravo: ATH }, terminals: [T("K", R + "alpha", "claude")], sendFails: (h) => h === "term_A" });
  w.seat.status = "idle";
  w.seat.onHints([mail(5)]);
  await w.seat.chain;
  assert.ok(w.alerter.isOpen("pane-lost:bravo"));
  w.registry.set("bravo", { ...ATH, tabId: "tNEW", leafId: "lNEW", handle: "term_NEW" });
  w.seat.onStatus("done");
  await w.seat.chain;
  assert.equal(w.seat.paneLost, null);
  assert.equal(w.alerter.isOpen("pane-lost:bravo"), false);
  assert.ok(w.orca.sends.includes("term_NEW"), "delivery goes to the repointed pane");
});

test("send.accepted === false (nested) and accepted === false (flat) both leave the mail pending, cursor unmoved", async () => {
  for (const res of [{ send: { accepted: false } }, { accepted: false }]) {
    const w = world({ seats: { bravo: ATH }, terminals: [], sendResult: res });
    w.seat.status = "idle";
    w.seat.onHints([mail(5)]);
    await w.seat.chain;
    assert.equal(w.seat.queue.size, 1, JSON.stringify(res));
    assert.equal(w.cursors.u, undefined, JSON.stringify(res));
    assert.ok(w.logs.some((l) => /send not accepted/.test(l)));
  }
});

test("probe: a seat with paneLost is kicked, never idle-probed", async () => {
  const w = world({ seats: { bravo: ATH }, terminals: [T("K", R + "alpha", "claude")] });
  w.seat.queue.add(mail(5));
  w.seat.paneLost = { tabId: "tA", leafId: "lA", until: w.advance(0) + 60_000 };
  let idle = 0;
  w.orca.isIdle = async () => { idle++; return true; };
  const kicks = [];
  const realKick = w.seat.kick.bind(w.seat);
  w.seat.kick = (r) => { kicks.push(r); return realKick(r); };
  const svc = { seats: new Map([["bravo", w.seat]]), status: () => [{ seat: "bravo", pending: 1, mode: "live", deliveries: 0 }], onAgentStatus: () => {} };
  await probeSeats({ service: svc, registry: w.registry, orca: w.orca, log: () => {} });
  assert.deepEqual(kicks, ["probe"]);
  assert.equal(idle, 0, "no idle probe against the dead pane");
});

test("reconcilePane honours the cooldown: no inventory call inside it, one after", async () => {
  const w = world({ seats: { bravo: ATH }, terminals: [T("K", R + "alpha", "claude")] });
  await w.seat.reconcilePane(new Error("x")); // none -> paneLost set
  const lists = w.orca.lists;
  assert.equal(await w.seat.reconcilePane(new Error("x")), null);
  assert.equal(w.orca.lists, lists, "inside cooldown");
  w.advance(61_000);
  await w.seat.reconcilePane(new Error("x"));
  assert.ok(w.orca.lists > lists, "after cooldown");
});

// ---- isIdle: the worktree-ps override is cursor-only ------------------------------------------

test("isIdle: tui-idle failure falls back to `worktree ps` done ONLY for cursor; other harnesses keep the original error", async () => {
  const exec = (cli, args, opts, cb) => {
    const j = (o) => cb(null, JSON.stringify({ ok: true, result: o }), "");
    if (args.includes("wait")) return cb(Object.assign(new Error("timed out"), { code: 1 }), "", "");
    if (args.includes("show")) return j({ terminal: { tabId: "t", leafId: "l" } });
    if (args.includes("ps")) return j({ worktrees: [{ agents: [{ paneKey: "t:l", state: "done" }] }] });
    return j({});
  };
  const orca = makeOrca({ cli: "x", exec });
  assert.equal(await orca.isIdle("h", 1, { harness: "cursor" }), true);
  await assert.rejects(orca.isIdle("h", 1, { harness: "claude" }), /timed out/);
  await assert.rejects(orca.isIdle("h", 1), /timed out/);
});

// ---- stream: token rotation, auth counters, body cancel, short streams ------------------------

const streamSpec = (file) => ({ seat: "bravo", mupot_agent_id: "a", mupot_token_file: file, auth_mode: "bearer" });
function stream(plan, { spec, extra = {}, max = 20 } = {}) {
  const ac = new AbortController();
  const logs = [];
  const delays = [];
  const alerts = [];
  const clears = [];
  let n = 0;
  const run = openInboxStream({
    spec, api: "https://pot.example", getSince: () => 0, onHints: () => {}, log: (l) => logs.push(l), signal: ac.signal,
    random: () => 1, sleep: async (ms) => { delays.push(ms); },
    alert: { alert: (k, t) => { alerts.push({ k, t }); return true; }, clear: (k) => clears.push(k) },
    fetchImpl: async (_u, init) => { n++; if (n >= max) ac.abort(); return plan(n, init, ac); },
    ...extra,
  });
  return { run, logs, delays, alerts, clears, calls: () => n };
}
const closing = (extraBody = {}) => ({ status: 200, ok: true, body: { getReader: () => ({ read: async () => ({ done: true }) }), ...extraBody } });
const refused = (status, body) => ({ status, ok: false, body });

test("PR #25 Codex P2: the token is read ONCE (as on main); a file replaced mid-run is not picked up without a restart", async () => {
  const f = path.join(TMP, "rot.token");
  fs.writeFileSync(f, "old-token-fixture");
  const seen = [];
  const s = stream((n, init) => {
    seen.push(init.headers.Authorization);
    if (n === 1) fs.writeFileSync(f, "new-token-fixture\n");
    return refused(401);
  }, { spec: streamSpec(f), max: 3 });
  await s.run;
  assert.deepEqual(seen, ["Bearer old-token-fixture", "Bearer old-token-fixture", "Bearer old-token-fixture"]);
});

test("authFails resets on a non-auth failure: 401,401,500,401,401 never reaches 3 consecutive refusals", async () => {
  const f = path.join(TMP, "a.token"); fs.writeFileSync(f, "t");
  const plan = [401, 401, 500, 401, 401];
  const s = stream((n) => (n <= plan.length ? refused(plan[n - 1]) : refused(401)), { spec: streamSpec(f), extra: { authAlertAttempts: 3 }, max: 7 });
  await s.run;
  assert.equal(s.alerts.length, 1, "only the 6th call (3 consecutive 401s since the 500) alerts");
  assert.match(s.alerts[0].t, /refused 3 times in a row/);
  // network error also restarts the run
  const s2 = stream((n) => { if (n === 3) throw new Error("ECONNRESET"); return refused(401); }, { spec: streamSpec(f), extra: { authAlertAttempts: 3 }, max: 5 });
  await s2.run;
  assert.equal(s2.alerts.length, 0, "401,401,reset,401,401 stays below 3");
});

test("a real open resets authFails and clears the auth alert; the next 401 run starts from zero", async () => {
  const f = path.join(TMP, "b.token"); fs.writeFileSync(f, "t");
  let t = 0;
  const s = stream((n) => (n === 3 ? closing() : refused(401)), { spec: streamSpec(f), extra: { authAlertAttempts: 3, now: () => (t += 10_000) }, max: 5 });
  await s.run;
  assert.ok(s.clears.includes("sse-auth:bravo"), "alert.clear(authKey) on open");
  assert.equal(s.alerts.length, 0, "401,401,open,401,401: the open reset the run (never 3 in a row)");
});

test("non-200 responses cancel their body", async () => {
  const f = path.join(TMP, "c.token"); fs.writeFileSync(f, "t");
  let cancelled = 0;
  const body = { cancel: async () => { cancelled++; } };
  const s = stream((n) => refused(n === 1 ? 401 : 503, body), { spec: streamSpec(f), max: 2 });
  await s.run;
  assert.equal(cancelled, 2);
});

test("a stream that closes right after a 200 backs off (no 0.5-1s reconnect loop); a stable one resets the backoff", async () => {
  const f = path.join(TMP, "d.token"); fs.writeFileSync(f, "t");
  const s = stream(() => closing(), { spec: streamSpec(f), max: 4 });
  await s.run;
  assert.deepEqual(s.delays.slice(0, 3), [1000, 2000, 4000], s.logs.join("\n"));
  let t = 0;
  const s2 = stream(() => closing(), { spec: streamSpec(f), extra: { now: () => (t += 60_000) }, max: 4 });
  await s2.run;
  assert.ok(s2.delays.every((d) => d === 1000), `stable streams stay at the base delay: ${s2.delays}`);
});

// ---- service: a startup weld 401 retries ------------------------------------------------------

test("startup probeWeld 401 retries with backoff and then opens the stream (the seat is not stopped)", async () => {
  const f = path.join(TMP, "e.token"); fs.writeFileSync(f, "t");
  const logs = [];
  let mcp = 0;
  let streams = 0;
  const fetchImpl = async (url) => {
    if (String(url).endsWith("/mcp")) {
      mcp++;
      if (mcp < 3) return { status: 401, ok: false };
      return { status: 200, ok: true, text: async () => JSON.stringify({ result: { bound_agent_id: "a1" } }) };
    }
    streams++;
    return { status: 200, ok: true, body: { getReader: () => ({ read: () => new Promise(() => {}) }) } };
  };
  const delays = [];
  const config = { stream_watch_ms: 0, mupot_api_url: "https://pot.example", fleets: [{ name: "f", host: "h", mode: "live", auth_mode: "bearer", transport: "sse", seats: [{ seat: "bravo", harness: "codex", mupot_agent_id: "a1", mupot_token_file: f }] }] };
  const state = { receipt() {}, setCursor() {}, getCursor: () => 0 };
  const svc = createSeatlink({ config, orca: {}, log: (l) => logs.push(l), host: "h", registry: { lookup: () => null }, state, herdrRunning: () => false, fetchImpl, alerter: makeAlerter({ log: () => {}, env: {} }), streamOptions: { random: () => 1, sleep: async (ms) => { delays.push(ms); await new Promise((r) => setImmediate(r)); } } });
  await svc.start();
  for (let i = 0; i < 50 && !streams; i++) await new Promise((r) => setImmediate(r));
  assert.equal(mcp, 3, "probed again until the token was accepted");
  assert.deepEqual(delays.slice(0, 2), [1000, 2000]);
  assert.equal(streams >= 1, true, "stream opened after the retry");
  assert.equal(svc.seats.get("bravo").weld, "ok");
  svc.stop();
});

test("startup weld failures that are config errors (weld_mismatch) are NOT retried", async () => {
  const f = path.join(TMP, "g.token"); fs.writeFileSync(f, "t");
  let mcp = 0;
  const fetchImpl = async () => { mcp++; return { status: 200, ok: true, text: async () => JSON.stringify({ result: { bound_agent_id: "someone-else" } }) }; };
  const config = { stream_watch_ms: 0, fleets: [{ name: "f", host: "h", mode: "live", auth_mode: "bearer", transport: "sse", seats: [{ seat: "bravo", harness: "codex", mupot_agent_id: "a1", mupot_token_file: f }] }] };
  const svc = createSeatlink({ config, orca: {}, log: () => {}, host: "h", registry: {}, state: { receipt() {}, setCursor() {}, getCursor: () => 0 }, herdrRunning: () => false, fetchImpl, streamOptions: { sleep: async () => {} } });
  await svc.start();
  await new Promise((r) => setImmediate(r));
  assert.equal(mcp, 1);
  assert.equal(svc.seats.get("bravo").weld, "weld_mismatch");
  svc.stop();
});
