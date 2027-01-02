// Usage reports (lib/usage-report.mjs). Every account, address, plan and number here is made up.
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { makeOrca } from "../lib/orca.mjs";
import { createHostKey, publicKeyX } from "../lib/setup/hostkey.mjs";
import { makeHealthWriter } from "../lib/health.mjs";
import { userAgent } from "../lib/user-agent.mjs";
import { CLOSED_FIRST_MS, CLOSED_MAX_MS, EVERY_MS, FIRST_MS, TROUBLE_MAX_MS, makeUsageReporter, postUsageReport, readingsFrom, reportText, signingFleet, usageWords, windowOf } from "../lib/usage-report.mjs";
import { main as cliMain } from "../lib/setup/cli.mjs";
import { makeTestIo } from "../lib/setup/io.mjs";
import { bot, fakeRun, grant, seat, world } from "./fixtures/computer.mjs";

const NOW = Date.parse("2027-01-01T16:40:00Z");
const READ = Date.parse("2027-01-01T16:38:00Z");
const RESET = Date.parse("2027-01-03T07:00:00Z");
const HOST_ID = "0f0e0d0c-1111-4222-8333-444455556666";
const win = (usedPercent, windowMinutes, resetsAt = RESET, more = {}) => ({ usedPercent, windowMinutes, resetsAt, resetDescription: "Sun 2:00 AM", ...more });
const ok = (p) => ({ status: "ok", updatedAt: READ, error: null, session: null, weekly: null, monthly: null, ...p });
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "seatlink-usage-"));
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const five = (pool, used_percent, resets_at = "2027-01-03T07:00:00.000Z", read_at = "2027-01-01T16:38:00.000Z") => ({ pool, used_percent, resets_at, read_at });

// Words that may leave in no form. Each one stands where `orca account list` has such a thing, or where it could.
const PRIVATE = ["ada@private.example", "Ada Private", "acct-5ecret-1", "org-5ecret-2", "Acme Secret Workspace", "plan-max-20x", "sk-5ecret-token", "/Users/ada", "4417.50", "keychain-5ecret"];
const [MAIL, NAME, ACCT, ORG, WORKSPACE, PLAN, TOKEN, HOME, PRICE, CRED] = PRIVATE;

// The shape of Orca's whole answer, with private things everywhere.
function orcaAnswer(rateLimits = {}) {
  const account = { id: ACCT, email: MAIL, organizationUuid: ORG, organizationName: WORKSPACE, home: HOME, authMethod: CRED };
  const meta = { credentialSource: CRED, account: { id: ACCT, email: MAIL }, readingAccount: { accountId: ACCT, runtime: NAME } };
  return {
    claude: { accounts: [account], activeAccountId: ACCT, systemDefaultEmail: MAIL },
    codex: { accounts: [account], systemDefault: { email: MAIL, workspaceLabel: WORKSPACE } },
    rateLimits: {
      claude: ok({ provider: MAIL, weekly: win(44, 10080, RESET, { resetDescription: NAME }), fableWeekly: win(8, 10080, RESET, { resetDescription: NAME }), planType: PLAN, extraUsage: { balance: PRICE }, usageMetadata: meta }),
      codex: ok({ session: win(12.5, 300), weekly: win(2, 10080), planType: PLAN, token: TOKEN, usageMetadata: meta }),
      opencodeGo: ok({ session: win(0, 300), weekly: win(0, 10080), monthly: win(1, 43200), extraUsage: { spent: PRICE } }),
      antigravity: ok({ session: win(0, 300), weekly: win(59, 10080), usageMetadata: meta, buckets: [
        { id: "g-w", group: MAIL, name: "Gemini Models · Weekly", ...win(59, 10080) },
        { id: "g-5", group: NAME, name: `Gemini Models · ${MAIL}`, ...win(3, 300) },
        { id: "3p-w", name: "Claude and GPT models · Weekly", ...win(0, 10080, null) },
        { id: "x", name: `${NAME} Models`, ...win(5, 300) },
      ] }),
      kimi: { status: "unavailable", updatedAt: READ, error: `${MAIL} is signed out`, session: null, weekly: win(9, 10080) },
      [MAIL]: ok({ weekly: win(50, 10080) }),
      inactiveClaudeAccounts: [{ accountId: ACCT, rateLimits: ok({ weekly: win(70, 10080) }) }],
      claudeTarget: { runtime: NAME },
      deepseek: ok({ prepaidBalance: PRICE, rateLimitResetCredits: { availableCount: PRICE } }),
      ...rateLimits,
    },
  };
}
const orcaSaying = (answer, calls = []) => makeOrca({ cli: "orca", exec: (cmd, args, opts, done) => { calls.push(args.join(" ")); done(null, JSON.stringify({ ok: true, result: answer }), ""); } });

// A reporter on a made-up computer with a real key file, a fake mupot and a clock that stands still.
function setup({ answer = () => json(200, { ok: true, stored: true }), orca = orcaSaying(orcaAnswer()), config = {}, fleet = {}, key = true, ...more } = {}) {
  const dir = tmp();
  const keyFile = path.join(dir, "host-key.jwk");
  if (key) createHostKey(keyFile);
  const sent = [], log = [];
  const clock = { t: NOW };
  const reporter = makeUsageReporter({
    config: { mupot_api_url: "https://pot.example", mupot_tenant: "example-tenant", usage_report: true, fleets: [{ name: "f", host: "box", host_agent_id: HOST_ID, host_key_file: keyFile, seats: [], ...fleet }], ...config },
    host: "box", orca, log: (l) => log.push(l), now: () => clock.t,
    fetchImpl: async (url, init) => { sent.push({ url, init, body: JSON.parse(init.body) }); return answer(sent.length, sent.at(-1)); },
    ...more,
  });
  return { dir, keyFile, sent, log, clock, reporter, payloads: () => sent.map((s) => JSON.parse(s.body.payload)) };
}

test("readings: each window of Orca's answer becomes its pool, with the time Orca read it", async () => {
  const got = readingsFrom(await orcaSaying(orcaAnswer()).accountRateLimits(), NOW);
  assert.deepEqual(got, [
    five("claude-week", 44), five("claude-fable-week", 8), five("codex-5h", 12.5), five("codex-week", 2), five("antigravity-gemini-week", 59), five("antigravity-gemini-5h", 3),
    five("opencode-go-5h", 0), five("opencode-go-week", 0), five("opencode-go-month", 1),
  ]);
});

test("readings: what is not known, not ok or not on the list is left out, never guessed", () => {
  const pools = (rl) => readingsFrom(rl, NOW).map((r) => r.pool);
  assert.deepEqual(pools({ claude: ok({ weekly: win(1, 10080) }) }), ["claude-week"], "the good one, for comparison");
  for (const status of ["error", "unavailable", "fetching", undefined, "OK"]) assert.deepEqual(pools({ claude: { ...ok({ weekly: win(1, 10080) }), status } }), [], `status ${status}`);
  for (const updatedAt of [0, null, undefined, "2027-01-01", NaN, NOW + 11 * 60_000, NOW - 91 * 24 * 3_600_000]) assert.deepEqual(pools({ claude: { ...ok({ weekly: win(1, 10080) }), updatedAt } }), [], `read at ${updatedAt}`);
  for (const resetsAt of [null, undefined, 0, "soon", READ + 63 * 24 * 3_600_000]) assert.deepEqual(pools({ claude: ok({ weekly: { ...win(1, 10080), resetsAt } }) }), [], `resets at ${resetsAt}`);
  for (const used of [null, undefined, "43", -1, 101, NaN, Infinity]) assert.deepEqual(pools({ claude: ok({ weekly: win(used, 10080) }) }), [], `used ${used}`);
  assert.deepEqual(pools({ mistralVibe: ok({ weekly: win(1, 10080) }), devin: ok({ weekly: win(1, 10080) }), __proto__: ok({ weekly: win(1, 10080) }) }), [], "not on the list");
  assert.deepEqual(pools({ claude: ok({ fableWeekly: win(8, 300) }) }), [], "the model's week with another length");
  assert.deepEqual(pools({ codex: ok({ fableWeekly: win(8, 10080) }) }), [], "the model's week is Claude's only");
  assert.deepEqual(pools({ claude: ok({ sonnetWeekly: win(8, 10080) }) }), [], "a window nobody has named");
  assert.deepEqual(pools({ codex: ok({ session: win(1, 10080) }) }), [], "a week in the place of five hours");
  assert.deepEqual(pools({ antigravity: ok({ weekly: win(1, 10080), buckets: [{ name: "New Models", ...win(1, 10080) }] }) }), [], "an unknown bucket, and not the total in its place");
  assert.deepEqual(pools({ copilot: ok({ monthly: win(1, 43200), buckets: [{ name: "Gemini Models", ...win(1, 43200) }] }) }), [], "only Antigravity has buckets with names");
  const twice = [{ name: "Gemini Models A", ...win(1, 300) }, { name: "Gemini Models B", ...win(90, 300) }];
  assert.deepEqual(pools({ antigravity: ok({ buckets: twice }) }), [], "two numbers for one pool: neither");
  assert.deepEqual(pools(null), []);
});

test("Orca's weekly window for one Claude model is the pool claude-fable-week, by exactly that name", async () => {
  const got = readingsFrom(await orcaSaying({ rateLimits: { claude: ok({ weekly: win(40, 10080), fableWeekly: win(7, 10080) }) } }).accountRateLimits(), NOW);
  assert.deepEqual(got, [five("claude-week", 40), five("claude-fable-week", 7)]);
  assert.match(reportText(got[1], NOW), /"pool":"claude-fable-week","used_percent":7,/);
  for (const pool of ["codex-fable-week", "claude-fable-5h", "claude-fable-month", "claude-week-fable"]) assert.equal(reportText(five(pool, 7), NOW), null, pool);
});

test("window lengths", () => {
  assert.deepEqual([299, 300, 10079, 10080, 43200, 44640, 40320].map(windowOf), ["5h", "5h", "week", "week", "month", "month", "month"]);
  assert.deepEqual([0, 60, 1440, 20160, null, undefined, "300"].map(windowOf), [null, null, null, null, null, null, null]);
});

test("the report is exactly the five fields, whatever else the reading carries", () => {
  const text = reportText({ ...five("claude-week", 43), email: MAIL, schema: "other" }, NOW);
  assert.equal(text, '{"schema":"mupot.usage.reading/v1","pool":"claude-week","used_percent":43,"resets_at":"2027-01-03T07:00:00.000Z","read_at":"2027-01-01T16:38:00.000Z"}');
  assert.ok(Buffer.byteLength(text) <= 512);
  for (const pool of [MAIL, "claude", "claude-week-ada", "claude-ada-week", "Claude-week", "claude-week\n", ACCT]) assert.equal(reportText(five(pool, 43), NOW), null, pool);
  assert.equal(reportText(five("claude-week", 43, MAIL), NOW), null);
  assert.equal(reportText(five("claude-week", 43, undefined, NAME), NOW), null);
});

test("the envelope: signed with the host key over the documented lines, no bearer, no redirect followed", async () => {
  const s = setup();
  await s.reporter.pass();
  assert.equal(s.sent.length, 9);
  const { url, init, body } = s.sent[0];
  assert.equal(url, "https://pot.example/api/fleet/usage");
  assert.equal(init.method, "POST");
  assert.equal(init.redirect, "manual");
  assert.deepEqual(Object.keys(init.headers).sort(), ["Content-Type", "User-Agent"]);
  assert.deepEqual(Object.keys(body).sort(), ["host_agent_id", "nonce", "payload", "sig", "ts"]);
  assert.equal(body.host_agent_id, HOST_ID);
  assert.equal(body.ts, NOW / 1000);
  assert.match(body.nonce, /^[A-Za-z0-9_-]{16,128}$/);
  // The bytes as mupot's page writes them down, put together here on their own.
  const lines = ["usage-report:v1", "example-tenant", HOST_ID, String(body.ts), body.nonce, crypto.createHash("sha256").update(body.payload).digest("hex")];
  const pub = crypto.createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: publicKeyX(s.keyFile) }, format: "jwk" });
  assert.ok(crypto.verify(null, Buffer.from(lines.join("\n")), pub, Buffer.from(body.sig, "base64url")));
  assert.equal(new Set(s.sent.map((x) => x.body.nonce)).size, 9, "a nonce is used once");
});

test("no private field can leave: not in a request, a log line or the status file, also when things fail", async () => {
  const everything = (s) => JSON.stringify([s.sent.map((x) => [x.url, x.init]), s.log, s.reporter.status()]);
  const clean = (text, where) => { for (const word of PRIVATE) assert.ok(!text.includes(word), `${word} in ${where}`); };
  for (const word of PRIVATE) assert.ok(JSON.stringify(orcaAnswer()).includes(word), `the made-up answer holds ${word}`);

  const good = setup();
  await good.reporter.pass();
  assert.equal(good.sent.length, 9);
  clean(everything(good), "a good round");
  for (const p of good.payloads()) {
    assert.deepEqual(Object.keys(p), ["schema", "pool", "used_percent", "resets_at", "read_at"]);
    assert.match(p.pool, /^[a-z0-9-]+$/);
    assert.match(p.resets_at + p.read_at, /^[0-9TZ:.-]+$/);
  }

  // Private text where a number, a time, a status or a window should be.
  const odd = (v) => ok({ weekly: { usedPercent: v, windowMinutes: v, resetsAt: v }, session: v, buckets: v });
  const bent = setup({ orca: orcaSaying(orcaAnswer(Object.fromEntries(["claude", "codex", "antigravity", "opencodeGo", "gemini"].map((k, i) => [k, { ...odd(PRIVATE[i]), ...(i % 2 ? { updatedAt: MAIL } : {}) }])))) });
  await bent.reporter.pass();
  assert.equal(bent.sent.length, 0);
  clean(everything(bent), "a bent answer");

  // Orca fails and says private things; the text of the command and its output stay inside.
  for (const exec of [
    (c, a, o, done) => done(Object.assign(new Error(`Command failed: ${MAIL}`), { code: 1 }), JSON.stringify({ ok: false, error: { code: "boom", message: `${ACCT} ${TOKEN}` } }), TOKEN),
    (c, a, o, done) => done(null, `not json ${MAIL}`, ""),
    (c, a, o, done) => done(null, JSON.stringify({ ok: true, result: { claude: { accounts: [{ email: MAIL }] } } }), ""),
  ]) {
    const s = setup({ orca: makeOrca({ cli: "orca", exec }) });
    await s.reporter.pass();
    assert.deepEqual([s.sent.length, s.reporter.status().state], [0, "orca"]);
    clean(everything(s), "a failed read");
    await assert.rejects(makeOrca({ cli: "orca", exec }).accountRateLimits(), (e) => { clean(`${e.message} ${e.stack}`, "the error"); return true; });
  }

  // mupot answers with private or unknown text: only known words are kept.
  for (const status of [400, 401, 403, 404, 500]) {
    const s = setup({ answer: () => json(status, { error: MAIL, detail: TOKEN }) });
    await s.reporter.pass();
    clean(everything({ ...s, sent: [] }), `HTTP ${status}`);
  }
});

test("a request is the envelope and the five fields, and nothing else, whatever Orca says", async () => {
  const s = setup();
  await s.reporter.pass();
  const readings = readingsFrom(await orcaSaying(orcaAnswer()).accountRateLimits(), NOW);
  assert.equal(s.sent.length, readings.length);
  for (const [i, { url, init, body }] of s.sent.entries()) {
    const { nonce, sig } = body;
    assert.match(nonce, /^[A-Za-z0-9_-]{32}$/);
    assert.match(sig, /^[A-Za-z0-9_-]{86}$/);
    // Put together again from the reading's four checked values: not one character more is in the bytes.
    const { pool, used_percent, resets_at, read_at } = readings[i];
    const payload = JSON.stringify({ schema: "mupot.usage.reading/v1", pool, used_percent, resets_at, read_at });
    assert.equal(init.body, JSON.stringify({ host_agent_id: HOST_ID, ts: NOW / 1000, nonce, payload, sig }));
    assert.equal(url, "https://pot.example/api/fleet/usage");
    assert.deepEqual(init.headers, { "Content-Type": "application/json", "User-Agent": userAgent() });
    assert.deepEqual(Object.keys(init).sort(), ["body", "headers", "method", "redirect", "signal"]);
  }
});

test("an answer of Orca that is nonsense sends nothing", async () => {
  for (const result of [null, 7, MAIL, [MAIL], {}, { rateLimits: null }, { rateLimits: MAIL }, { rateLimits: [ok({ weekly: win(1, 10080) })] }, { rateLimits: { claude: MAIL, codex: [TOKEN], gemini: { status: MAIL } } }]) {
    const s = setup({ orca: orcaSaying(result) });
    await s.reporter.pass();
    assert.equal(s.sent.length, 0, JSON.stringify(result));
    assert.ok(["orca", "nothing"].includes(s.reporter.status().state), JSON.stringify(result));
    for (const word of PRIVATE) assert.ok(!JSON.stringify([s.log, s.reporter.status()]).includes(word), word);
  }
});

test("accountRateLimits keeps numbers and window names only", async () => {
  const calls = [];
  const rl = await orcaSaying(orcaAnswer(), calls).accountRateLimits();
  assert.deepEqual(calls, ["account list --json"]);
  assert.deepEqual(rl.claude, { status: "ok", updatedAt: READ, session: null, weekly: { usedPercent: 44, windowMinutes: 10080, resetsAt: RESET }, fableWeekly: { usedPercent: 8, windowMinutes: 10080, resetsAt: RESET }, monthly: null, buckets: [] });
  assert.ok(!("inactiveClaudeAccounts" in rl) && !("claudeTarget" in rl));
  for (const word of [ACCT, ORG, WORKSPACE, PLAN, TOKEN, HOME, PRICE, CRED]) assert.ok(!JSON.stringify(rl).includes(word), word);
});

test("no host key: nothing is read and nothing is sent, no key is made, and it says what is missing", async () => {
  for (const [what, over] of [["no file named", { fleet: { host_key_file: undefined } }], ["file missing", { key: false }], ["only another computer's", { fleet: { host: "other" } }]]) {
    const calls = [];
    const s = setup({ ...over, orca: orcaSaying(orcaAnswer(), calls) });
    const before = fs.readdirSync(s.dir);
    assert.equal(await s.reporter.pass(), EVERY_MS);
    assert.deepEqual([calls.length, s.sent.length, s.reporter.status().state], [0, 0, "no_host_key"], what);
    assert.deepEqual(fs.readdirSync(s.dir), before, `${what}: no file is written`);
    assert.match(s.log[0], /no host key.*host_key_file/);
    await s.reporter.pass();
    assert.equal(s.log.length, 1, "said once");
  }
  const loose = setup();
  fs.chmodSync(loose.keyFile, 0o644);
  await loose.reporter.pass();
  assert.equal(loose.reporter.status().state, "no_host_key", "a key others can read is not used");
});

test("no host id yet: waits; an id the service found by itself is used", async () => {
  const seats = new Map();
  const s = setup({ fleet: { host_agent_id: undefined }, service: { seats } });
  await s.reporter.pass();
  assert.deepEqual([s.sent.length, s.reporter.status().state], [0, "not_approved"]);
  seats.set("a", { hostIdentity: { keyFile: "/another/key", hostAgentId: "wrong" } });
  seats.set("b", { hostIdentity: { keyFile: s.keyFile, hostAgentId: HOST_ID } });
  await s.reporter.pass();
  assert.equal(s.sent[0].body.host_agent_id, HOST_ID);
});

test("an address that is not plain https, or no workspace: nothing is sent", async () => {
  for (const config of [{ mupot_api_url: "http://pot.example" }, { mupot_api_url: "https://good@evil.example" }, { mupot_tenant: undefined }]) {
    const s = setup({ config });
    await s.reporter.pass();
    assert.deepEqual([s.sent.length, s.reporter.status().state], [0, "no_address"]);
  }
});

test("the fleet seatlink manages is the only one that signs for this computer, also when its key cannot be used", async () => {
  const other = tmp();
  createHostKey(path.join(other, "key.jwk"));
  for (const host_key_file of [undefined, "/nonexistent/key.jwk"]) {
    const s = setup({ config: { fleets: [{ name: "m", managed_by: "seatlink init", host: "box", host_agent_id: HOST_ID, host_key_file }, { name: "second", host: "box", host_agent_id: "another-name", host_key_file: path.join(other, "key.jwk") }] } });
    await s.reporter.pass();
    assert.deepEqual([s.sent.length, s.reporter.status().state], [0, "no_host_key"], String(host_key_file));
  }
});

test("the key of the fleet seatlink manages is used before any other of this computer", () => {
  const f = (o) => ({ host_key_file: "/k", ...o });
  const managed = f({ name: "m", managed_by: "seatlink init" });
  assert.equal(signingFleet({ fleets: [f({ name: "a", host_agent_id: "x" }), f({ name: "o", host: "other" }), managed] }, "box").name, "m");
  assert.equal(signingFleet({ fleets: [f({ name: "a" }), f({ name: "b", host_agent_id: "x" })] }, "box").name, "b");
  assert.equal(signingFleet({ fleets: [f({ name: "o", host: "other" }), { name: "n" }] }, "box"), null);
});

test("a reading is sent once; a new one is sent when Orca has read again", async () => {
  let claude = ok({ weekly: win(44, 10080) });
  const s = setup({ orca: { accountRateLimits: async () => ({ claude }) } });
  assert.equal(await s.reporter.pass(), EVERY_MS);
  assert.equal(await s.reporter.pass(), EVERY_MS);
  assert.equal(s.sent.length, 1);
  claude = { ...claude, updatedAt: READ + 60_000 };
  await s.reporter.pass();
  assert.deepEqual(s.payloads().map((p) => p.read_at), ["2027-01-01T16:38:00.000Z", "2027-01-01T16:39:00.000Z"]);
  assert.equal(s.log.length, 1, s.log.join("\n"));
  assert.deepEqual(s.reporter.status(), { state: "ok", sent_at: "2027-01-01T16:40:00.000Z" });
});

test("switched off at mupot: one request, one log line, then hours of quiet; it goes on by itself when it is on", async () => {
  let on = false;
  const s = setup({ answer: () => (on ? json(200, { ok: true, stored: true }) : json(404, { error: "usage_gearbox_off" })) });
  const waits = [];
  for (let i = 0; i < 5; i++) waits.push(await s.reporter.pass());
  assert.deepEqual(waits, [CLOSED_FIRST_MS, 2 * CLOSED_FIRST_MS, 4 * CLOSED_FIRST_MS, CLOSED_MAX_MS, CLOSED_MAX_MS]);
  assert.equal(s.sent.length, 5, "the other pools are not tried");
  assert.equal(s.log.length, 1);
  on = true;
  assert.equal(await s.reporter.pass(), EVERY_MS);
  assert.equal(s.sent.length, 5 + 9);
  assert.equal(s.log.length, 2);
});

test("no answer or a server error: backs off to an hour, says it once, and sends the same reading later", async () => {
  const offline = () => { throw new Error("offline"); };
  for (const [answer, each] of [[offline, 1], [() => json(503, { error: "grant_check_unavailable" }), 9], [() => json(429, {}), 9], [() => new Response("<html>", { status: 200 }), 9]]) {
    let down = true;
    const s = setup({ answer: () => (down ? answer() : json(200, { ok: true, stored: false })) });
    const waits = [];
    for (let i = 0; i < 5; i++) waits.push(await s.reporter.pass());
    assert.deepEqual(waits, [EVERY_MS, 2 * EVERY_MS, 4 * EVERY_MS, TROUBLE_MAX_MS, TROUBLE_MAX_MS]);
    assert.deepEqual([s.sent.length, s.log.length, s.reporter.status().state], [5 * each, 1, "trouble"]);
    down = false;
    assert.equal(await s.reporter.pass(), EVERY_MS);
    assert.equal(s.sent.length, 5 * each + 9);
  }
});

test("one reading that keeps getting 503 does not hold back the ones after it", async () => {
  const s = setup({ answer: (_n, { body }) => (JSON.parse(body.payload).pool === "claude-week" ? json(503, { error: "usage_unavailable" }) : json(200, { ok: true, stored: true })) });
  assert.equal(await s.reporter.pass(), EVERY_MS);
  assert.equal(new Set(s.payloads().map((p) => p.pool)).size, 9);
  assert.equal(s.sent.length, 9, "each once");
  assert.equal(await s.reporter.pass(), 2 * EVERY_MS, "the wait stays that of trouble");
  assert.deepEqual([s.sent.length, s.payloads().at(-1).pool, s.reporter.status().state, s.reporter.status().reason], [10, "claude-week", "trouble", "usage_unavailable"]);
  assert.match(s.log[0], /could not take all of the readings just now \(usage_unavailable\)/);
});

test("after a 503, an answer about the door or the computer, or no answer, ends the round", async () => {
  for (const [later, state] of [[() => json(404, { error: "usage_gearbox_off" }), "closed"], [() => json(403, { error: "not_granted" }), "refused"], [() => json(400, { error: "bad_request" }), "rejected"], [() => { throw new Error("offline"); }, "trouble"]]) {
    const s = setup({ answer: (n) => (n === 1 ? json(503, { error: "usage_unavailable" }) : later()) });
    await s.reporter.pass();
    assert.deepEqual([s.sent.length, s.reporter.status().state], [2, state]);
  }
});

test("not accepted or not approved: asks again in hours and says which of the two", async () => {
  for (const [status, error, words] of [[401, "unauthorized", /signature/], [403, "not_granted", /flight control/]]) {
    const s = setup({ answer: () => json(status, { error }) });
    assert.equal(await s.reporter.pass(), CLOSED_FIRST_MS);
    assert.deepEqual([s.sent.length, s.reporter.status().state], [1, "refused"]);
    assert.match(s.log[0], words);
  }
});

test("a report mupot does not take is not sent again, and the other pools still go", async () => {
  const s = setup({ answer: (n) => (n === 1 ? json(400, { error: "invalid_pool" }) : json(200, { ok: true, stored: true })) });
  await s.reporter.pass();
  await s.reporter.pass();
  assert.equal(s.sent.length, 9);
  assert.match(s.log[0], /claude-week \(invalid_pool\)/);
  assert.deepEqual([s.reporter.status().state, s.reporter.status().reason], ["partly", "invalid_pool"], "not said to have them all, also a round later");
  assert.doesNotMatch(s.log.join("\n"), /has the latest readings/);
});

test("a used nonce is tried once more with a new one", async () => {
  const key = crypto.generateKeyPairSync("ed25519").privateKey;
  const nonces = [];
  const post = (fetchImpl) => postUsageReport({ api: "https://pot.example", tenant: "t", hostAgentId: HOST_ID, key, text: "{}", fetchImpl });
  const replay = async (_u, init) => { nonces.push(JSON.parse(init.body).nonce); return nonces.length === 1 ? json(409, { error: "replay" }) : json(200, { ok: true, stored: true }); };
  assert.deepEqual(await post(replay), { state: "kept" });
  assert.equal(new Set(nonces).size, 2);
  let n = 0;
  assert.deepEqual(await post(async () => (n++, json(409, { error: "replay" }))), { state: "trouble", reason: "replay" });
  assert.equal(n, 2);
  assert.deepEqual(await post(async () => new Response(null, { status: 302 })), { state: "closed", reason: "http_302" });
});

test("stopping or without the serve lock: nothing is read or sent, and a round stops between two reports", async () => {
  let blocked = true;
  const calls = [];
  const s = setup({ orca: orcaSaying(orcaAnswer(), calls), blocked: () => blocked, answer: (n) => { blocked = n >= 2; return json(200, { ok: true, stored: true }); } });
  await s.reporter.pass();
  assert.deepEqual([calls.length, s.sent.length], [0, 0]);
  blocked = false;
  await s.reporter.pass();
  assert.equal(s.sent.length, 2);
});

test("the timer: a minute after the start, then what each round says; a throwing round does not end it", async () => {
  const timers = [];
  const s = setup({ orca: { accountRateLimits: async () => null }, setTimer: (f, ms) => { timers.push({ f, ms }); return { unref() {} }; } });
  s.reporter.start();
  assert.deepEqual(timers.map((t) => t.ms), [FIRST_MS]);
  await timers[0].f();
  await timers[1].f();
  assert.deepEqual(timers.map((t) => t.ms), [FIRST_MS, EVERY_MS, EVERY_MS]);
});

test("the question to Orca: given 15 seconds, and asked as nobody's terminal or chat", async (t) => {
  const mine = ["ORCA_TERMINAL_HANDLE", "ORCA_AGENT_SESSION_ID", "ORCA_PANE_KEY", "CODEX_THREAD_ID"];
  const before = mine.map((k) => process.env[k]);
  t.after(() => mine.forEach((k, i) => (before[i] === undefined ? delete process.env[k] : (process.env[k] = before[i]))));
  for (const k of mine) process.env[k] = "made-up";
  let asked;
  await makeOrca({ cli: "orca", exec: (_c, _a, opts, done) => { asked = opts; done(null, JSON.stringify({ ok: true, result: { rateLimits: {} } }), ""); } }).accountRateLimits();
  assert.equal(asked.timeout, 15_000);
  assert.deepEqual(mine.filter((k) => k in asked.env), []);
});

test("a fault nobody foresaw does not end the reporting: the next round is asked for, and its text stays inside", async () => {
  const s = setup({ loadKey: () => { throw new Error(MAIL); } });
  assert.equal(await s.reporter.pass(), EVERY_MS);
  assert.deepEqual([s.reporter.status().state, s.reporter.status().reason], ["trouble", "error"]);
  assert.ok(!s.log.join("\n").includes(MAIL));
});

// run-headless.mjs itself, its imports replaced: what it gives the reporter as `blocked`.
test("the background service blocks usage reports once it is stopping or has lost the serve lock", async () => {
  const source = fs.readFileSync(new URL("../run-headless.mjs", import.meta.url), "utf8").replace(/^import .*;\n/gm, "");
  for (const end of ["lock lost", "SIGTERM"]) {
    let held = true, given;
    const signals = {};
    vm.runInNewContext(source, {
      makeUsageReporter: (o) => { given = o; return { start() {}, status() {} }; }, loadConfig: () => ({ usage_report: true }),
      makeServeLock: () => ({ release() {}, verify: () => held }), guardServe: ({ onServe }) => { onServe(); return { stop() {} }; }, serveLockEnabled: () => true,
      makeHealthWriter: () => ({ tick() {} }), currentVersion: () => "test", thisHost: () => "box", hasManagedFleet: () => false, grantReloadEnabled: () => false,
      resolveHerdrSeatsFile: () => null, resolveNotifyScript: () => null, makeAlerter: () => ({}), createApprovalCache: () => ({}), createSeatlink: () => ({ seats: new Map(), start: async () => {}, stop: async () => {} }), herdrServedUuids: () => [],
      makeOrcaGate: () => ({ problem: () => null }), resolveOrcaCli: () => "orca", makeOrca: () => ({}), makeRegistry: () => ({}), makeStatusReporter: () => ({}), clampStatusInterval: () => 0,
      makeOrcaMailBridge: () => ({}), makeOperatorNotifier: () => null, LOG_FILE: "unused", appendLine() {}, console: { log() {} }, setInterval: () => {},
      process: { on: (s, f) => (signals[s] = f), exit() {} },
    });
    assert.equal(given.blocked(), false);
    if (end === "lock lost") held = false;
    else await signals.SIGTERM();
    assert.equal(given.blocked(), true, end);
  }
});

test("the status file says how usage reports stand, and nothing of them while they are off", () => {
  const written = [];
  const base = { service: { status: () => [], seats: new Map() }, version: "test", now: () => NOW, write: (_f, v) => written.push(v) };
  makeHealthWriter({ ...base, usage: () => undefined }).tick();
  makeHealthWriter({ ...base, usage: () => ({ state: "ok", sent_at: null }) }).tick();
  assert.ok(!("usage" in written[0]));
  assert.deepEqual(written[1].usage, { state: "ok", sent_at: null });
});

const look = async (extra, usage, { fleet = {}, role } = {}) => {
  const w = world({ bots: [bot("Alpha")], granted: [grant("Alpha", 1)], extra, fleets: (w) => [w.managed([seat("Alpha", 1)], fleet)] });
  const state = path.join(w.home, "state");
  fs.mkdirSync(state, { recursive: true });
  fs.writeFileSync(path.join(state, "service-status.json"), JSON.stringify({ at: new Date().toISOString(), role, seats: [], usage }));
  const io = makeTestIo();
  await cliMain(["doctor"], { io, home: w.home, env: { HOME: w.home }, siblingConfig: "/nonexistent/x", platform: "linux", uid: process.getuid(), hostName: "example-host", orcaCli: "/usr/bin/orca", node: "/usr/bin/node", pluginDir: path.join(import.meta.dirname, ".."), stateDir: state, run: fakeRun(w), fetchImpl: w.fetchImpl });
  return io.text();
};

// Every answer mupot's usage door can give (mupot src/usage/routes.ts and signed-report.ts), and what
// the sender does with it: requests of the first round, the waits of five rounds, and the words.
const HOURS = [1, 2, 4, 6, 6].map((h) => h * CLOSED_FIRST_MS);
const MINUTES = [10, 20, 40, 60, 60].map((m) => m * 60_000);
const STEADY = Array(5).fill(EVERY_MS);
const ANSWERS = [
  ["stored", 200, { ok: true, stored: true }, { state: "ok", first: 9, waits: STEADY, says: /has the latest readings/ }],
  ["older reading kept", 200, { ok: true, stored: false }, { state: "ok", first: 9, waits: STEADY, says: /has the latest readings/ }],
  ["usage_gearbox_off", 404, { error: "usage_gearbox_off" }, { state: "closed", first: 1, waits: HOURS, says: /switched off there/ }],
  ["unauthorized", 401, { error: "unauthorized", detail: "x" }, { state: "refused", first: 1, waits: HOURS, says: /signature.*clock/ }],
  ["not_granted", 403, { error: "not_granted", detail: "x" }, { state: "refused", first: 1, waits: HOURS, says: /flight control/ }],
  ["grant_check_unavailable", 503, { error: "grant_check_unavailable", detail: "x" }, { state: "trouble", first: 9, waits: MINUTES, says: /\(grant_check_unavailable\)/ }],
  ["usage_unavailable", 503, { error: "usage_unavailable", detail: "x" }, { state: "trouble", first: 9, waits: MINUTES, says: /\(usage_unavailable\)/ }],
  ["replay", 409, { error: "replay", detail: "x" }, { state: "trouble", first: 18, waits: MINUTES, says: /\(replay\)/ }],
  ["bad_request", 400, { error: "bad_request", detail: "x" }, { state: "rejected", first: 1, waits: HOURS, says: /did not accept the form of the request \(bad_request\)/ }],
];

for (const [name, status, body, want] of ANSWERS) {
  test(`the door answers ${name}: requests, waits, one log line and doctor's note`, async () => {
    const s = setup({ answer: () => json(status, body) });
    const waits = [await s.reporter.pass()];
    assert.equal(s.sent.length, want.first);
    for (let i = 1; i < 5; i++) waits.push(await s.reporter.pass());
    assert.deepEqual(waits, want.waits);
    assert.equal(s.reporter.status().state, want.state);
    assert.equal(s.log.length, 1, s.log.join("\n"));
    assert.match(s.log[0], want.says);
    const doctor = await look({ usage_report: true }, s.reporter.status());
    assert.match(doctor, want.says);
    assert.match(doctor, /Usage reports/);
  });
}

test("the two reports overlapped: the next round sends that reading again with a new nonce", async () => {
  const s = setup({ answer: (n) => (n === 1 ? json(503, { error: "usage_unavailable" }) : json(200, { ok: true, stored: true })) });
  await s.reporter.pass();
  await s.reporter.pass();
  assert.equal(s.sent.length, 9 + 1, "the other eight went in the same round; only this one is left");
  assert.equal(s.sent[9].body.payload, s.sent[0].body.payload);
  assert.notEqual(s.sent[9].body.nonce, s.sent[0].body.nonce);
});

test("a request refused as a whole is not held against the reading: it is sent when the door takes it", async () => {
  let refuse = true;
  const s = setup({ answer: () => (refuse ? json(400, { error: "bad_request" }) : json(200, { ok: true, stored: true })) });
  await s.reporter.pass();
  refuse = false;
  await s.reporter.pass();
  assert.equal(s.sent.length, 1 + 9);
});

test("doctor: silent while off, and plain about a wrong value, the plugin, a missing key and mupot's answer", async () => {
  const [off, wrong, plugin, noKey, closed, fine, fresh] = await Promise.all([
    look({}), look({ usage_report: "true" }), look({ usage_report: true, serve: undefined }), look({ usage_report: true }, undefined, { fleet: { host_key_file: "/nonexistent/key.jwk" } }),
    look({ usage_report: true }, { state: "closed", reason: "usage_gearbox_off", sent_at: null }), look({ usage_report: true }, { state: "ok", sent_at: new Date(Date.now() - 300_000).toISOString() }), look({ usage_report: true }),
  ]);
  assert.doesNotMatch(off, /Usage reports/);
  assert.match(wrong, /Off: "usage_report".*exactly true/);
  assert.match(plugin, /only the background service sends them/);
  assert.match(plugin, /no "serve": "headless".*has reported/);
  assert.doesNotMatch(plugin, /uses the Orca plugin/);
  assert.match(noKey, /On, but nothing is sent: no host key/);
  assert.match(closed, /On: mupot does not take usage reports \(switched off there/);
  assert.match(fine, /✓ On: mupot has the latest readings\. Last one taken by mupot 5 min ago\./);
  assert.match(fresh, /has not reported about them yet/);
  // A background service runs on a config without "serve" as well, and sends them: say how they stand.
  const bare = await look({ usage_report: true, serve: undefined }, { state: "ok", sent_at: null }, { role: "headless" });
  assert.match(bare, /✓ On: mupot has the latest readings\./);
  assert.doesNotMatch(bare, /only the background service/);
});
