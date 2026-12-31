// 0.2.5: approve a computer and its bots from one link. Seatlink asks mupot's approval
// door (contract v1) when whoami says not_enrolled, shows the link and the short code it computed
// itself, and falls back to today's text and enrollment-request.txt wherever there is no door.
// Fake mupot only (test/fixtures/approval-server.mjs, written from the contract, not from the client).
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { computerCode, approvalBots, approvalBotNames, approvalName, canonicalApprovalMessage, requestApproval, createApprovalCache, waitingWordsFor, approvalLines, approvalNote, approvalLogLine, makeApprovalReasonLog, APPROVE_WORDING, APPROVAL_SIG_DOMAIN } from "../lib/approval-link.mjs";
import { waitForHostId, waitingWords } from "../lib/host-identity.mjs";
import { createHostKey } from "../lib/setup/hostkey.mjs";
import { loadHostKey } from "../lib/channel.mjs";
import { MANAGED_BY } from "../lib/setup/init.mjs";
import { makeTestIo } from "../lib/setup/io.mjs";
import { main } from "../lib/setup/cli.mjs";
import { resolveGrantedSeats, watchGrants, describe } from "../lib/grant-watch.mjs";
import { createSeatlink } from "../lib/service.mjs";
import { makeRegistry } from "../lib/registry.mjs";
import { approvalServer, contractBytes, contractCode } from "./fixtures/approval-server.mjs";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "seatlink-approval-"));
const NO_SIBLING = "/nonexistent/seatlink-test/fleets.json";
const API = "https://mupot.mumega.com";
const ORCA_BOT = { id: "bot-juniper", name: "Juniper", agent: "claude", paused: false };
const OTHER_BOT = { id: "bot-scout", name: "Scout", agent: "codex", paused: false };
const BOTS = [{ name: "Scout", agent_id: null }, { name: "Juniper", agent_id: null }];
const GUEST_HOST = "11111111-2222-4333-8444-555555555555";
const json = (status, body, type = "application/json") => new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers: { "content-type": type } });

function freshKey() {
  const f = path.join(tmp(), "host-key.jwk");
  const x = createHostKey(f);
  return { file: f, x, key: loadHostKey(f) };
}
const ask = (k, srv, over = {}) => requestApproval({ api: API, tenant: "mumega", key: k.key, computer: "testbox", bots: BOTS, fetchImpl: srv.fetchImpl, ...over });

// ── the pieces: the code, the signed bytes, the names ────────────────────────────────────────

test("short code: the contract's algorithm; the client and the independent fake agree; shape XXXX-XXXX in Crockford base32", () => {
  const k = freshKey();
  const code = computerCode("mumega", k.x);
  assert.match(code, /^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/);
  assert.equal(code, contractCode("mumega", k.x));
  assert.notEqual(code, computerCode("other", k.x), "another workspace, another code");
  assert.notEqual(code, computerCode("mumega", freshKey().x));
  // A fixed vector, so a change of the domain tag or the bit order is caught: SHA-256 of
  // "seatlink-computer-code:v1\nmumega\nAAAA", first 5 bytes.
  const d = crypto.createHash("sha256").update("seatlink-computer-code:v1\nmumega\nAAAA").digest();
  const n = [...d.subarray(0, 5)].reduce((a, b) => a * 256n + BigInt(b), 0n);
  const alpha = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
  let s = "";
  for (let i = 7; i >= 0; i--) s += alpha[Number((n >> BigInt(5 * i)) & 31n)];
  assert.equal(computerCode("mumega", "AAAA"), `${s.slice(0, 4)}-${s.slice(4)}`);
});

test("signed bytes: domain tag, tenant, x, ts, nonce, computer, bot count, then name TAB agent id per bot, joined by newlines, no trailing newline", () => {
  assert.equal(APPROVAL_SIG_DOMAIN, "seat-events-approval-request:v1");
  const args = { tenant: "mumega", x: "XX", ts: 1700000000, nonce: "n".repeat(16), computer: "box", bots: [{ name: "Juniper", agent_id: "agent-1" }, { name: "Scout", agent_id: null }] };
  const want = "seat-events-approval-request:v1\nmumega\nXX\n1700000000\nnnnnnnnnnnnnnnnn\nbox\n2\nJuniper\tagent-1\nScout\t";
  assert.equal(canonicalApprovalMessage(args).toString("utf8"), want);
  assert.equal(contractBytes(args).toString("utf8"), want);
});

test("names: control characters and tabs become spaces, trimmed, at most 80 characters, never half a surrogate pair; bots unique ignoring case, sorted, at most 16", () => {
  assert.equal(approvalName("  my\tbox\r\nname  "), "my box  name");
  assert.equal(approvalName("\u2028\u0007  "), null);
  assert.equal(approvalName(null), null);
  const long = approvalName("x".repeat(200));
  assert.equal(long.length, 80);
  const emoji = approvalName("a" + "😀".repeat(100));
  assert.ok(emoji.length <= 80 && !/[\ud800-\udbff]$/.test(emoji), "at most 80 UTF-16 units, no half pair");
  assert.equal(approvalName("😀".repeat(41)).length, 80, "41 emoji are cut to 40: 80 units under either counting rule");
  assert.equal(Array.from(approvalName("😀".repeat(41))).length, 40);
  const bots = approvalBots([{ name: "scout", agent_id: "A-1" }, { name: "Scout" }, "Juniper", { name: "  " }, { name: "Orca", agent_id: "-bad" }, { name: "ok", agent_id: "9z_-" }]);
  assert.deepEqual(bots.map((b) => [b.name, b.agent_id]), [["Juniper", null], ["ok", "9z_-"], ["Orca", null], ["scout", "A-1"]]);
  assert.equal(approvalBots(Array.from({ length: 40 }, (_, i) => `bot${String(i).padStart(2, "0")}`)).length, 16);
  assert.deepEqual(approvalBots([]), []);
});

// ── the request ──────────────────────────────────────────────────────────────────────────────

test("a request: signed by the host key over the contract bytes, no Authorization, never a redirect, the pinned origin, only the contract's keys, no private key", async () => {
  const k = freshKey();
  const srv = approvalServer();
  const r = await ask(k, srv, { api: `${API}/` });
  assert.equal(r.ok, true);
  assert.equal(srv.calls.length, 1);
  const c = srv.calls[0];
  assert.equal(c.url, `${API}/api/fleet/events/approval-request`);
  assert.equal(c.method, "POST");
  assert.equal(c.redirect, "manual");
  assert.deepEqual(Object.keys(c.headers), ["Content-Type"], "no Authorization header");
  assert.deepEqual(Object.keys(c.body).sort(), ["bots", "computer", "nonce", "sig", "ts", "x"]);
  assert.equal(c.body.x, k.x);
  assert.equal(c.body.computer, "testbox");
  assert.deepEqual(c.body.bots, [{ name: "Juniper", agent_id: null }, { name: "Scout", agent_id: null }], "sorted, so every caller sends the same list");
  assert.ok(crypto.verify(null, contractBytes({ tenant: "mumega", ...c.body }), crypto.createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: k.x }, format: "jwk" }), Buffer.from(c.body.sig, "base64url")));
  assert.ok(!c.raw.includes(JSON.parse(fs.readFileSync(k.file, "utf8")).d), "the private key is never sent");
  assert.ok(Buffer.byteLength(c.raw) < 8192);
});

test("success: link, code (the fake's, equal to the local one), expiry; the same computer and bots get the same open request back", async () => {
  const k = freshKey();
  const srv = approvalServer();
  const a = await ask(k, srv);
  assert.equal(a.ok, true);
  assert.equal(a.created, true);
  assert.match(a.url, /^https:\/\/mupot\.mumega\.com\/computers\/approve\/creq_[0-9a-f]{32}$/);
  assert.equal(a.code, computerCode("mumega", k.x));
  assert.ok(a.expiresAt > Date.now() + 23 * 3600_000);
  const b = await ask(k, srv);
  assert.equal(b.created, false);
  assert.equal(b.url, a.url);
  assert.equal(b.expiresAt, a.expiresAt);
  const c = await ask(k, srv, { bots: [{ name: "Other" }] });
  assert.notEqual(c.url, a.url, "different bots replace the open request");
});

test("the link is accepted only on exactly the pinned mupot origin: the five hostile hosts and a look-alike public host are malformed", async () => {
  const k = freshKey();
  const ok = await ask(k, approvalServer());
  assert.equal(ok.ok, true);
  assert.match(ok.url, /^https:\/\/mupot\.mumega\.com\/computers\/approve\/creq_/);
  for (const publicOrigin of [
    "https://evil.example", "https://mupot.mumega.com.evil.example", "https://evil.example:8443", "https://xn--mupot-mumega-xyz.example", "https://127.0.0.1",
    "https://sibling.mumega.com", "https://mupot.mumega.com:8443", "http://mupot.mumega.com", "https://user:pw@mupot.mumega.com", "javascript:alert(1)//",
  ]) {
    const r = await ask(k, approvalServer({ publicOrigin }));
    assert.deepEqual([r.ok, r.reason], [false, "malformed"], publicOrigin);
  }
  // Another pot, pinned to its own origin, gets its own link.
  const other = await ask(k, approvalServer({ publicOrigin: "https://pot.example.org" }), { api: "https://pot.example.org" });
  assert.equal(other.ok, true);
  assert.match(other.url, /^https:\/\/pot\.example\.org\/computers\/approve\//);
});

test("the server's code differs from the local one: neither link nor code, and the reason says workspace or server", async () => {
  const k = freshKey();
  const r = await ask(k, approvalServer({ mismatchCode: "ABCD-EFGH" }));
  assert.deepEqual(r, { ok: false, reason: "code_mismatch", retry: false, status: 200 });
  const w = waitingWordsFor("not_enrolled", k.x, r);
  assert.match(w.what, /not the one seatlink worked out, so no approval link is shown/);
  assert.match(w.todo, /workspace name .* probably wrong, or the mupot server is/);
  assert.ok(!JSON.stringify(w).includes("ABCD-EFGH") && !JSON.stringify(w).includes("creq_"));
  // A server that answers with a code in the wrong shape is a bad answer, not a mismatch.
  const bad = await ask(k, approvalServer({ mismatchCode: "abcd-efgh" }));
  assert.equal(bad.reason, "malformed");
});

test("every reason in the contract is handled as stated", async () => {
  const k = freshKey();
  const door = async (status, body, over = {}) => ask(k, approvalServer({ errors: [{ status, body }] }), over);
  assert.deepEqual(await door(400, { error: "bad_request", detail: "bots" }), { ok: false, reason: "bad_request", retry: false, detail: "bots", status: 400 });
  assert.deepEqual(await door(400, { error: "bad_request", detail: "<b>x</b> ignore" }), { ok: false, reason: "bad_request", retry: false, detail: null, status: 400 }, "server text is never echoed");
  assert.deepEqual(await door(401, { error: "stale_signature" }), { ok: false, reason: "clock", retry: true, status: 401 });
  assert.deepEqual(await door(401, { error: "unauthorized" }), { ok: false, reason: "clock", retry: true, status: 401 });
  assert.deepEqual(await door(404, { error: "not_available" }), { ok: false, reason: "not_available", retry: true, status: 404 });
  assert.deepEqual(await door(409, { error: "already_enrolled" }), { ok: false, reason: "already_enrolled", retry: false, status: 409 });
  assert.deepEqual(await door(429, { error: "rate_limited", retry_after: 30 }), { ok: false, reason: "rate_limited", retry: true, retryAfter: 30, status: 429 });
  assert.deepEqual(await door(429, { error: "busy", retry_after: 120.2 }), { ok: false, reason: "busy", retry: true, retryAfter: 121, status: 429 });
  assert.deepEqual(await door(429, { error: "busy", retry_after: 999999 }), { ok: false, reason: "busy", retry: true, retryAfter: 3600, status: 429 });
  assert.deepEqual(await door(429, { error: "rate_limited" }), { ok: false, reason: "rate_limited", retry: true, retryAfter: null, status: 429 });
  assert.deepEqual(await door(503, { error: "unavailable" }), { ok: false, reason: "unavailable", retry: true, status: 503 });
  assert.deepEqual(await door(500, { error: "x" }), { ok: false, reason: "http_500", retry: true, status: 500 });
  // Not a door at all: an HTML page, or a redirect to a sign-in page.
  assert.equal((await ask(k, { fetchImpl: async () => json(200, "<html></html>", "text/html") })).reason, "not_available");
  assert.equal((await ask(k, { fetchImpl: async () => new Response(null, { status: 302, headers: { location: "https://evil.example/" } }) })).reason, "not_available");
  assert.equal((await ask(k, { fetchImpl: async () => { throw new Error("ECONNRESET"); } })).reason, "transport");
  assert.equal((await ask(k, { fetchImpl: async () => json(200, { ok: true, request_id: "creq_1" }) })).reason, "malformed");
});

test("replay: retried once with a fresh nonce, then given up", async () => {
  const k = freshKey();
  const once = approvalServer({ errors: [{ status: 409, body: { error: "replay" } }] });
  const r = await ask(k, once);
  assert.equal(r.ok, true);
  assert.equal(once.calls.length, 2);
  assert.notEqual(once.calls[0].body.nonce, once.calls[1].body.nonce);
  const twice = approvalServer({ errors: [{ status: 409, body: { error: "replay" } }, { status: 409, body: { error: "replay" } }] });
  assert.equal((await ask(k, twice)).reason, "replay");
  assert.equal(twice.calls.length, 2);
});

test("nothing is sent for a bad address, no name, or no bots", async () => {
  const k = freshKey();
  const srv = approvalServer();
  assert.equal((await ask(k, srv, { api: "https://mupot.mumega.com@evil.example" })).reason, "bad_address");
  assert.equal((await ask(k, srv, { api: "http://mupot.mumega.com" })).reason, "bad_address");
  assert.equal((await ask(k, srv, { computer: " \t" })).reason, "no_key");
  assert.equal((await ask(k, srv, { bots: [] })).reason, "no_bots");
  assert.equal((await ask(k, srv, { bots: [{ name: " " }] })).reason, "no_bots");
  assert.equal(srv.calls.length, 0);
});

// ── the cache: ask again only after the link expired ─────────────────────────────────────────

test("cache: the open link is kept until it expires, then a new one is asked; retry_after is respected; refusals that cannot change are not repeated", async () => {
  const k = freshKey();
  let clock = Date.now();
  const sec = () => Math.floor(clock / 1000);
  const srv = approvalServer({ now: sec, expiresInSec: 3600 });
  const cache = createApprovalCache({ now: () => clock });
  const args = { api: API, tenant: "mumega", key: k.key, computer: "testbox", bots: BOTS, fetchImpl: srv.fetchImpl, nowSec: sec };
  const a = await cache.ask(args);
  clock += 1_800_000;
  assert.equal((await cache.ask(args)).url, a.url);
  assert.equal(srv.calls.length, 1, "no second request while the link is open");
  clock += 1_800_001; // expires_at has passed
  const b = await cache.ask(args);
  assert.equal(srv.calls.length, 2);
  assert.equal(b.created, true);
  assert.notEqual(b.url, a.url);
  assert.ok(b.expiresAt > clock);
  // retry_after
  const busy = approvalServer({ now: sec, errors: [{ status: 429, body: { error: "busy", retry_after: 90 } }] });
  const c2 = createApprovalCache({ now: () => clock });
  const a2 = { ...args, fetchImpl: busy.fetchImpl };
  assert.equal((await c2.ask(a2)).reason, "busy");
  clock += 60_000;
  assert.equal((await c2.ask(a2)).reason, "busy");
  assert.equal(busy.calls.length, 1, "not asked again inside retry_after");
  clock += 31_000;
  assert.equal((await c2.ask(a2)).ok, true);
  assert.equal(busy.calls.length, 2);
  // bad_request / code_mismatch: not repeated by this cache
  const mm = approvalServer({ now: sec, mismatchCode: "ABCD-EFGH" });
  const c3 = createApprovalCache({ now: () => clock });
  await c3.ask({ ...args, fetchImpl: mm.fetchImpl });
  clock += 3_600_000_000;
  await c3.ask({ ...args, fetchImpl: mm.fetchImpl });
  assert.equal(mm.calls.length, 1);
  // other bots: a different request, asked at once
  assert.equal((await cache.ask({ ...args, bots: [{ name: "Else" }] })).ok, true);
});

// ── the words ────────────────────────────────────────────────────────────────────────────────

test("words: with a link they lead with it, the code and who can approve; every other answer leaves today's words alone", async () => {
  const k = freshKey();
  const a = await ask(k, approvalServer());
  const w = waitingWordsFor("not_enrolled", k.x, a);
  assert.match(w.what, /Waiting for approval of this computer/);
  assert.ok(w.todo.startsWith(APPROVE_WORDING));
  assert.ok(w.todo.includes(`Code: ${a.code} (the page shows the same code)`));
  assert.ok(w.todo.endsWith(`\n${a.url}`), "the link is last, on a line of its own: nothing glued to it");
  assert.ok(!w.todo.includes(k.x), "the public key is not the lead any more");
  const lines = approvalLines(a);
  assert.equal(lines.at(-1), a.url);
  assert.equal(lines[0], APPROVE_WORDING);
  assert.match(lines.join("\n"), /Sent to mupot: this computer "testbox" with the bots Juniper, Scout\./);
  assert.match(lines.join("\n"), /after that, run seatlink doctor for a new one/);
  assert.doesNotMatch(lines.join("\n"), /makes a new one/, "a one-shot command does not promise to ask again");
  assert.match(approvalLines(a, { service: true }).join("\n"), /seatlink makes a new one when it ends/);
  assert.match(waitingWordsFor("not_enrolled", k.x, a, { service: true }).todo, /seatlink makes a new one when it ends/);
  const today = waitingWords("not_enrolled", k.x);
  for (const approval of [null, undefined]) assert.deepEqual(waitingWordsFor("not_enrolled", k.x, approval), today);
  // Every refusal keeps today's words first (the admin code stays as the last resort) and adds its own reason (0.2.6).
  for (const approval of [{ ok: false, reason: "not_available", retry: true }, { ok: false, reason: "already_enrolled", retry: false }, { ok: false, reason: "transport", retry: true }]) {
    const w2 = waitingWordsFor("not_enrolled", k.x, approval);
    assert.equal(w2.what, today.what);
    assert.ok(w2.todo.startsWith(today.todo), "the admin code is still there, first");
    assert.ok(w2.note && w2.todo.includes(w2.note));
  }
  assert.deepEqual(waitingWordsFor("clock", k.x, a), waitingWords("clock", k.x), "only not_enrolled changes");
  assert.match(waitingWordsFor("not_enrolled", k.x, { ok: false, reason: "bad_request", detail: "bots" }).note, /did not take the approval-link request \(bots\)/);
  assert.match(waitingWordsFor("not_enrolled", k.x, { ok: false, reason: "busy", retryAfter: 30 }).note, /try again in 30 seconds/);
  assert.match(waitingWordsFor("not_enrolled", k.x, { ok: false, reason: "busy", retryAfter: 30 }, { service: true }).note, /seatlink asks again in 30 seconds/);
  assert.match(waitingWordsFor("not_enrolled", k.x, { ok: false, reason: "clock" }).note, /clock is right/);
});

// ── init, doctor, service ────────────────────────────────────────────────────────────────────

function guestHome({ seats = false } = {}) {
  const home = tmp();
  const dir = path.join(home, ".config/orca-seatlink");
  const kf = path.join(dir, "host-key.jwk");
  const x = createHostKey(kf);
  const config = {
    config_version: 1, serve: "headless", serve_lock: true, mupot_api_url: API, mupot_tenant: "mumega",
    fleets: [{ name: "seatlink-testbox", managed_by: MANAGED_BY, host: "testbox", mode: "live", transport: "channel", auth_mode: "oauth-harness", host_key_file: kf,
      seats: seats ? [{ seat: "juniper", harness: "claude", mupot_agent_id: GUEST_HOST, delivery_kind: "bot", bot_id: ORCA_BOT.id, bot_name: ORCA_BOT.name, bot_mail_type: "handoff", inbox_mode: "attached", enabled: true }] : [] }],
  };
  fs.writeFileSync(path.join(dir, "fleets.json"), JSON.stringify(config), { mode: 0o600 });
  return { home, kf, x, cfgFile: path.join(dir, "fleets.json"), dir };
}
function fakeRun(bots = [OTHER_BOT, ORCA_BOT]) {
  return async (cmd, args) => {
    if (args.at(-1) === "--help") return { ok: true, code: 0, stdout: "Usage: orca bot list [--json]", stderr: "" };
    if (args[0] === "bot" && args[1] === "list") return { ok: true, code: 0, stdout: JSON.stringify({ ok: true, result: { bots } }), stderr: "" };
    if (cmd === "pgrep") return { ok: false, code: 1, stdout: "", stderr: "" };
    if (args.join(" ").startsWith("--user show -p LoadState")) return { ok: true, code: 0, stdout: "not-found\n", stderr: "" };
    return { ok: true, code: 0, stdout: "", stderr: "" };
  };
}
const cliDeps = (home, over = {}) => ({ home, env: { HOME: home }, siblingConfig: NO_SIBLING, platform: "linux", uid: process.getuid(), hostName: "testbox", orcaCli: "/usr/bin/orca", node: "/usr/bin/node", pluginDir: path.join(import.meta.dirname, ".."), stateDir: path.join(home, "state"), run: fakeRun(), ...over });

test("init, not approved yet: shows the link and the local code, writes the link at the top of enrollment-request.txt with the admin steps below", async () => {
  const b = guestHome();
  const srv = approvalServer();
  const io = makeTestIo(["", "", "y"]);
  assert.equal(await main(["init", "--no-service"], { io, ...cliDeps(b.home, { fetchImpl: srv.fetchImpl }) }), 0, io.text());
  const out = io.text();
  const door = srv.calls.filter((c) => c.url.endsWith("/approval-request"));
  assert.equal(door.length, 1);
  assert.deepEqual(door[0].body.bots.map((x) => x.name), ["Juniper", "Scout"]);
  assert.equal(door[0].body.computer, "testbox");
  assert.ok(out.includes(APPROVE_WORDING));
  const link = out.match(/^\s*(https:\/\/mupot\.mumega\.com\/computers\/approve\/\S+)$/m)?.[1];
  assert.match(link, /^https:\/\/mupot\.mumega\.com\/computers\/approve\/creq_[0-9a-f]{32}$/);
  assert.ok(out.includes(`Code: ${contractCode("mumega", b.x)} (the page shows the same code)`));
  assert.ok(out.includes('Sent to mupot: this computer "testbox" with the bots Juniper, Scout.'));
  assert.ok(!out.includes(b.x), "no public-key code once there is a working link");
  assert.doesNotMatch(out, /Send this code to your admin|Your admin approves your bots/, "the manual admin steps are not repeated");
  assert.match(out, /Open the link above and approve this computer; that covers its bots too\./);
  assert.match(out, /If the link does not work: step-by-step notes for your admin are in .*enrollment-request\.txt/);
  assert.doesNotMatch(out, /seatlink makes a new one/, "init is a one-shot command");
  const file = fs.readFileSync(path.join(b.dir, "enrollment-request.txt"), "utf8").split("\n");
  assert.equal(file[0], "Seatlink enrollment request");
  assert.equal(file[2], APPROVE_WORDING);
  assert.equal(file[3], `Code: ${contractCode("mumega", b.x)} (the page shows the same code)`);
  assert.ok(file.includes(link) && file.indexOf(link) < file.indexOf("For the admin. Run these from a human mupot session (an agent sign-in is refused):"));
  const txt = file.join("\n");
  assert.ok(txt.indexOf(APPROVE_WORDING) < txt.indexOf("For the admin."), "link first, admin steps below");
  assert.match(txt, /1\. create_agent/);
  assert.match(txt, /register_agent_key/);
  assert.match(txt, /seat_event_grant/);
});

test("init on a pot without the door (404 not_available): today's text and enrollment-request.txt, unchanged", async () => {
  const b = guestHome();
  const srv = approvalServer({ doorOff: true });
  const io = makeTestIo(["", "", "y"]);
  assert.equal(await main(["init", "--no-service"], { io, ...cliDeps(b.home, { fetchImpl: srv.fetchImpl }) }), 0, io.text());
  const out = io.text();
  assert.match(out, /Waiting for mupot to approve this computer\./);
  assert.ok(out.includes(`Send this code to your admin: ${b.x}`));
  assert.doesNotMatch(out, /Open this link|creq_/);
  const file = fs.readFileSync(path.join(b.dir, "enrollment-request.txt"), "utf8");
  assert.doesNotMatch(file, /Open this link/);
  assert.match(file.split("\n").slice(0, 3).join("\n"), /^Seatlink enrollment request\n\nComputer: testbox/);
  // The bytes of the old text: nothing but the new approval lines differ from a run with no door at all.
  const b2 = guestHome();
  const io2 = makeTestIo(["", "", "y"]);
  await main(["init", "--no-service"], { io: io2, ...cliDeps(b2.home, { fetchImpl: async (url, init) => (String(url).endsWith("/approval-request") ? json(404, { error: "not_available" }) : approvalServer().fetchImpl(url, init)) }) });
  assert.equal(fs.readFileSync(path.join(b2.dir, "enrollment-request.txt"), "utf8").replace(/[0-9A-Za-z_-]{43}/g, "X"), file.replace(/[0-9A-Za-z_-]{43}/g, "X"));
});

test("init: a code mismatch shows neither link nor code, and says the workspace name or the server is wrong", async () => {
  const b = guestHome();
  const io = makeTestIo(["", "", "y"]);
  assert.equal(await main(["init", "--no-service"], { io, ...cliDeps(b.home, { fetchImpl: approvalServer({ mismatchCode: "ABCD-EFGH" }).fetchImpl }) }), 0, io.text());
  const out = io.text();
  assert.match(out, /not the one seatlink worked out, so no approval link is shown/);
  assert.match(out, /workspace name .* probably wrong, or the mupot server is/);
  assert.doesNotMatch(out, /ABCD-EFGH|creq_|Open this link/);
  assert.ok(!out.includes(b.x), "a mismatch shows no public-key code either, anywhere on the screen");
  assert.doesNotMatch(out, /Send this code to your admin|Your admin approves your bots|notes for your admin/);
  assert.match(out, /Fix the workspace name/);
  assert.doesNotMatch(fs.readFileSync(path.join(b.dir, "enrollment-request.txt"), "utf8"), /Open this link|ABCD-EFGH|creq_/);
});

test("init: already_enrolled from the door means whoami is asked again and answers", async () => {
  const b = guestHome();
  const registered = {};
  let whoamiCalls = 0;
  const srv = approvalServer({ registered });
  const fetchImpl = async (url, init) => {
    if (String(url).endsWith("/whoami") && ++whoamiCalls === 1) return json(404, { error: "not_enrolled" });
    if (String(url).endsWith("/approval-request")) registered[b.x] = GUEST_HOST; // approved a moment ago
    return srv.fetchImpl(url, init);
  };
  const io = makeTestIo(["", "", "y"]);
  assert.equal(await main(["init", "--no-service"], { io, ...cliDeps(b.home, { fetchImpl }) }), 0, io.text());
  assert.equal(whoamiCalls, 2);
  assert.match(io.text(), /mupot has approved this computer/);
  assert.doesNotMatch(io.text(), /Open this link/);
});

test("init: other errors (bad_request, clock, busy) fall back to the admin text and say why there is no link", async () => {
  for (const [status, body, re] of [
    [400, { error: "bad_request", detail: "bots" }, /did not take the approval-link request \(bots\)/],
    [401, { error: "stale_signature" }, /refused the approval-link request.*clock is right/],
    [429, { error: "busy", retry_after: 45 }, /mupot is busy, so there is no link yet: try again in 45 seconds/],
  ]) {
    const b = guestHome();
    const io = makeTestIo(["", "", "y"]);
    assert.equal(await main(["init", "--no-service"], { io, ...cliDeps(b.home, { fetchImpl: approvalServer({ errors: [{ status, body }] }).fetchImpl }) }), 0, io.text());
    assert.ok(io.text().includes(`Send this code to your admin: ${b.x}`), io.text());
    assert.match(io.text(), re);
    assert.doesNotMatch(io.text(), /Open this link/);
  }
});

test("doctor, not approved yet: the link and the code come first, and it exits 1", async () => {
  for (const seats of [false, true]) {
    const b = guestHome({ seats });
    const srv = approvalServer({});
    const io = makeTestIo();
    assert.equal(await main(["doctor"], { io, ...cliDeps(b.home, { fetchImpl: srv.fetchImpl }) }), 1);
    const out = io.text();
    assert.ok(out.includes(APPROVE_WORDING), `seats=${seats}\n${out}`);
    assert.match(out, /^https:\/\/mupot\.mumega\.com\/computers\/approve\/creq_[0-9a-f]{32}/m);
    assert.ok(out.includes(`Code: ${contractCode("mumega", b.x)} (the page shows the same code)`));
    assert.match(out, /Who acts: you or the bot's owner/);
    assert.equal(srv.calls.filter((c) => c.url.endsWith("/approval-request")).length, 1);
  }
  const off = guestHome();
  const io = makeTestIo();
  assert.equal(await main(["doctor"], { io, ...cliDeps(off.home, { fetchImpl: approvalServer({ doorOff: true }).fetchImpl }) }), 1);
  assert.match(io.text(), new RegExp(`Waiting for mupot to approve this computer\\.[\\s\\S]*Send this code to your admin: ${off.x}`));
  const offline = guestHome({ seats: true });
  const srv = approvalServer();
  await main(["doctor", "--offline"], { io: makeTestIo(), ...cliDeps(offline.home, { fetchImpl: srv.fetchImpl }) });
  assert.equal(srv.calls.length, 0, "--offline asks nobody");
});

test("the service (grant watch): one log line with the link; the same link is not logged again; a new link after it expires", async () => {
  const b = guestHome();
  let clock = Date.now();
  const sec = () => Math.floor(clock / 1000);
  const srv = approvalServer({ clock: sec, expiresInSec: 3600 });
  const config = JSON.parse(fs.readFileSync(b.cfgFile, "utf8"));
  const listBots = async () => ({ ok: true, bots: [OTHER_BOT, ORCA_BOT] });
  const approvals = createApprovalCache({ now: () => clock });
  const deps = { host: "testbox", fetchImpl: srv.fetchImpl, listBots, approvals };
  const first = await resolveGrantedSeats({ config, ...deps });
  assert.equal(first.state, "waiting");
  assert.equal(first.reason, "not_enrolled");
  assert.equal(first.approval.ok, true);
  const line = describe(first);
  assert.ok(line.startsWith(`Waiting for approval of this computer. ${APPROVE_WORDING}`));
  assert.match(line, /\nhttps:\/\/mupot\.mumega\.com\/computers\/approve\/creq_[0-9a-f]{32}$/, "service line: the link last, on its own line");
  assert.match(line, /seatlink makes a new one when it ends/);
  assert.ok(line.includes(`Code: ${contractCode("mumega", b.x)}`));
  const logs = [];
  const ac = new AbortController();
  let n = 0;
  const sleep = async () => {
    clock += 10 * 60_000;
    if (++n === 3) clock += 60 * 60_000; // the link expires before the fourth look
    if (n === 5) ac.abort();
  };
  await watchGrants({ config, current: first, ...deps, log: (l) => logs.push(l), onChange: async () => {}, signal: ac.signal, sleep });
  const links = logs.map((l) => l.match(/creq_[0-9a-f]{32}/)?.[0]);
  assert.equal(logs.length, 1, "one new line: the new link after the first expired");
  assert.notEqual(links[0], first.approval.url.match(/creq_[0-9a-f]{32}/)[0]);
  assert.equal(srv.calls.filter((c) => c.url.endsWith("/approval-request")).length, 2);
});

test("the service (hand-made fleet without a host id): waitForHostId asks for the link and says it once per link", async () => {
  const b = guestHome({ seats: true });
  const srv = approvalServer({ registered: {} });
  let release;
  const gate = new Promise((r) => (release = r));
  const logs = [];
  const orca = { listTerminals: async () => [], sendPrompt: async () => ({ accepted: true }), isIdle: async () => true, send: async () => ({ ok: true }) };
  const config = JSON.parse(fs.readFileSync(b.cfgFile, "utf8"));
  const svc = createSeatlink({
    config: { ...config, channel_keepalive_ms: 0, stream_watch_ms: 0 }, orca, registry: makeRegistry({ orca, file: path.join(tmp(), "registry.json") }),
    state: { getCursor: () => 0, setCursor: () => {}, receipt: () => {} }, host: "testbox", log: (l) => logs.push(l), herdrRunning: () => false,
    fetchImpl: srv.fetchImpl, WebSocketImpl: class { addEventListener() {} send() {} close() {} }, hostIdOptions: { sleep: () => gate },
    listBots: async () => ({ ok: true, bots: [OTHER_BOT, ORCA_BOT] }),
  });
  await svc.start();
  for (let i = 0; i < 80; i++) await new Promise((r) => setImmediate(r));
  const said = logs.filter((l) => l.includes(APPROVE_WORDING));
  assert.equal(said.length, 1, logs.join("\n"));
  assert.match(said[0], /creq_[0-9a-f]{32}/);
  assert.ok(said[0].includes("(seatlink keeps checking by itself)"));
  assert.deepEqual(srv.calls.filter((c) => c.url.endsWith("/approval-request")).map((c) => c.body.bots.map((x) => x.name)), [["Juniper"]], "only the bots this computer serves, by their Orca name (bot_name), not the seat label");
  release();
  await svc.stop();
});

test("waitForHostId: onWaiting hears about a new link, and still once per reason without one", async () => {
  const k = freshKey();
  const seen = [];
  let n = 0;
  const approve = async () => (++n < 3 ? { ok: true, url: `https://x/computers/approve/creq_${n}` } : { ok: false, reason: "not_available" });
  const srv = approvalServer();
  let polls = 0;
  const fetchImpl = async (url, init) => {
    if (String(url).endsWith("/whoami") && ++polls > 4) return json(200, { ok: true, agent_id: GUEST_HOST, tenant: "mumega", granted: [] });
    return srv.fetchImpl(url, init);
  };
  const id = await waitForHostId({ api: API, tenant: "mumega", key: k.key, fetchImpl, sleep: async () => {}, approve, onWaiting: (r, retry, a) => seen.push([r, a?.url ?? a?.reason ?? null]) });
  assert.equal(id, GUEST_HOST);
  assert.deepEqual(seen, [["not_enrolled", "https://x/computers/approve/creq_1"], ["not_enrolled", "https://x/computers/approve/creq_2"], ["not_enrolled", "not_available"]]);
  // A throwing approver never breaks the wait.
  polls = 3;
  assert.equal(await waitForHostId({ api: API, tenant: "mumega", key: k.key, fetchImpl, sleep: async () => {}, approve: async () => { throw new Error("boom"); } }), GUEST_HOST);
});

test("the log and the screen never hold the private key or a bearer", async () => {
  const b = guestHome();
  const d = JSON.parse(fs.readFileSync(b.kf, "utf8")).d;
  const srv = approvalServer();
  const io = makeTestIo(["", "", "y"]);
  await main(["init", "--no-service", "--verbose"], { io, ...cliDeps(b.home, { fetchImpl: srv.fetchImpl }) });
  assert.ok(!io.text().includes(d));
  assert.ok(!fs.readFileSync(path.join(b.dir, "enrollment-request.txt"), "utf8").includes(d));
  for (const c of srv.calls) assert.ok(!JSON.stringify(c.headers).toLowerCase().includes("authorization"));
});

// ── round 2: one bot list, pinned link host, bounds, wording ─────────────────────────────────

const doorCalls = (srv) => srv.calls.filter((c) => c.url.endsWith("/approval-request"));
const names = (c) => c.body.bots.map((x) => x.name);

test("the wording is true either way and pinned: README step 3, the CHANGELOG, the screen and the file all carry it", () => {
  assert.equal(APPROVE_WORDING, "Open this link and sign in to approve this computer. If you can't approve it, send the link to the bot's owner or to an admin of their team.");
  const readme = fs.readFileSync(new URL("../README.md", import.meta.url), "utf8");
  const changelog = fs.readFileSync(new URL("../CHANGELOG.md", import.meta.url), "utf8");
  assert.ok(readme.includes(APPROVE_WORDING), "README step 3");
  assert.ok(changelog.includes(APPROVE_WORDING), "CHANGELOG 0.3.1");
  for (const f of [readme, changelog, fs.readFileSync(new URL("../lib/approval-link.mjs", import.meta.url), "utf8")]) {
    assert.doesNotMatch(f, /you, for your own bots|you can approve it yourself/i, "no promise that a person may approve their own computer");
  }
});

test("approvalBotNames: seats name their bot by bot_name (never the seat label), else by bot_id; no seat means every bot; Orca unreadable means null", () => {
  const listed = { ok: true, bots: [ORCA_BOT, OTHER_BOT] };
  assert.deepEqual(approvalBotNames({ seats: [], listed }), ["Juniper", "Scout"]);
  assert.deepEqual(approvalBotNames({ seats: [{ seat: "assistant-seat", bot_name: "Juniper" }], listed }), ["Juniper"]);
  assert.deepEqual(approvalBotNames({ seats: [{ seat: "x", bot_id: "bot-scout" }, { seat: "gone", bot_id: "nope" }, { seat: "off", bot_name: "Off", enabled: false }], listed }), ["Scout"]);
  assert.deepEqual(approvalBotNames({ seats: [{ seat: "terminal-seat" }], listed }), [], "a seat with no bot names nothing");
  assert.equal(approvalBotNames({ seats: [], listed: { ok: false } }), null);
  assert.equal(approvalBotNames({ seats: [{ bot_name: "Juniper" }], listed: undefined }), null);
});

test("init --bot Juniper=<agent> asks for approval of Juniper only, not every Orca bot", async () => {
  const b = guestHome();
  const srv = approvalServer();
  const io = makeTestIo(["", "", "y"]);
  assert.equal(await main(["init", "--no-service", "--bot", `Juniper=${GUEST_HOST}`], { io, ...cliDeps(b.home, { fetchImpl: srv.fetchImpl }) }), 0, io.text());
  assert.equal(doorCalls(srv).length, 1);
  assert.deepEqual(names(doorCalls(srv)[0]), ["Juniper"]);
  assert.match(io.text(), /Sent to mupot: this computer "testbox" with the bots Juniper\./);
  // The saved config now has one seat, so a later doctor sends the same list and keeps the same open request.
  const io2 = makeTestIo();
  await main(["doctor"], { io: io2, ...cliDeps(b.home, { fetchImpl: srv.fetchImpl }) });
  assert.deepEqual(doorCalls(srv).map(names), [["Juniper"], ["Juniper"]]);
});

test("init, doctor, the service and grant-watch send the same list for the same computer, so none replaces another's open request", async () => {
  const b = guestHome();
  const srv = approvalServer();
  assert.equal(await main(["init", "--no-service"], { io: makeTestIo(["", "", "y"]), ...cliDeps(b.home, { fetchImpl: srv.fetchImpl }) }), 0);
  await main(["doctor"], { io: makeTestIo(), ...cliDeps(b.home, { fetchImpl: srv.fetchImpl }) });
  const config = JSON.parse(fs.readFileSync(b.cfgFile, "utf8"));
  await resolveGrantedSeats({ config, host: "testbox", fetchImpl: srv.fetchImpl, listBots: async () => ({ ok: true, bots: [OTHER_BOT, ORCA_BOT] }) });
  const lists = doorCalls(srv).map((c) => JSON.stringify([c.body.computer, c.body.bots]));
  assert.equal(lists.length, 3);
  assert.equal(new Set(lists).size, 1, lists.join("\n"));
});

test("cache: the list A, then B, then A asks the server again (B replaced A there); not_available is kept for an hour", async () => {
  const k = freshKey();
  let clock = Date.now();
  const srv = approvalServer();
  const cache = createApprovalCache({ now: () => clock });
  const base = { api: API, tenant: "mumega", key: k.key, computer: "testbox", fetchImpl: srv.fetchImpl };
  const a1 = await cache.ask({ ...base, bots: ["Juniper"] });
  const b1 = await cache.ask({ ...base, bots: ["Juniper", "Scout"] });
  const a2 = await cache.ask({ ...base, bots: ["Juniper"] });
  assert.equal(srv.calls.length, 3, "A, B, A: three asks");
  assert.notEqual(a1.url, b1.url);
  assert.equal(a2.created, true, "the server made A again: B had replaced it");
  assert.notEqual(a2.url, b1.url);
  assert.equal((await cache.ask({ ...base, bots: ["Juniper"] })).url, a2.url);
  assert.equal(srv.calls.length, 3, "the same list again is cached");
  // A pot without the door: asked once, then not for an hour.
  const off = approvalServer({ doorOff: true });
  const c2 = createApprovalCache({ now: () => clock });
  const args = { ...base, fetchImpl: off.fetchImpl, bots: ["Juniper"] };
  assert.equal((await c2.ask(args)).reason, "not_available");
  clock += 59 * 60_000;
  await c2.ask(args);
  assert.equal(off.calls.length, 1);
  clock += 2 * 60_000;
  await c2.ask(args);
  assert.equal(off.calls.length, 2);
});

test("Orca down: no caller sends a request (service, grant-watch, doctor), and init sends none when it cannot list bots", async () => {
  const b = guestHome({ seats: true });
  const srv = approvalServer();
  // service
  const logs = [];
  const orca = { listTerminals: async () => [], sendPrompt: async () => ({ accepted: true }), isIdle: async () => true, send: async () => ({ ok: true }) };
  const config = JSON.parse(fs.readFileSync(b.cfgFile, "utf8"));
  for (const listBots of [undefined, async () => ({ ok: false }), async () => { throw new Error("orca down"); }]) {
    const svc = createSeatlink({
      config: { ...config, channel_keepalive_ms: 0, stream_watch_ms: 0 }, orca, registry: makeRegistry({ orca, file: path.join(tmp(), "registry.json") }),
      state: { getCursor: () => 0, setCursor: () => {}, receipt: () => {} }, host: "testbox", log: (l) => logs.push(l), herdrRunning: () => false,
      fetchImpl: srv.fetchImpl, WebSocketImpl: class { addEventListener() {} send() {} close() {} }, hostIdOptions: { sleep: () => new Promise(() => {}) },
      ...(listBots ? { listBots } : {}),
    });
    await svc.start();
    for (let i = 0; i < 60; i++) await new Promise((r) => setImmediate(r));
    await svc.stop();
  }
  assert.equal(doorCalls(srv).length, 0, "the service sends nothing while Orca cannot be listed");
  assert.ok(logs.some((l) => l.includes("Waiting for mupot to approve this computer.") && l.includes("Run seatlink doctor to see the code")), "and says today's words, without the code");
  assert.ok(!logs.some((l) => l.includes(b.x)), "no log line holds the admin code");
  // grant-watch
  const g = guestHome();
  const r = await resolveGrantedSeats({ config: JSON.parse(fs.readFileSync(g.cfgFile, "utf8")), host: "testbox", fetchImpl: srv.fetchImpl, listBots: async () => ({ ok: false }) });
  assert.equal(r.state, "waiting");
  assert.equal(r.approval.reason, "no_bot_list");
  assert.equal(doorCalls(srv).length, 0);
  const thrown = await resolveGrantedSeats({ config: JSON.parse(fs.readFileSync(g.cfgFile, "utf8")), host: "testbox", fetchImpl: srv.fetchImpl, listBots: async () => { throw new Error("x"); } });
  assert.equal(thrown.state, "waiting");
  assert.equal(thrown.approval.reason, "no_bot_list", "nothing sent, and the answer says why");
  assert.equal(doorCalls(srv).length, 0);
  // doctor with `orca bot list` failing
  const d = guestHome({ seats: true });
  const down = async () => ({ ok: false, code: 1, stdout: "", stderr: "orca is not running" });
  await main(["doctor"], { io: makeTestIo(), ...cliDeps(d.home, { fetchImpl: srv.fetchImpl, run: down }) });
  const d2 = guestHome();
  await main(["doctor"], { io: makeTestIo(), ...cliDeps(d2.home, { fetchImpl: srv.fetchImpl, run: down }) });
  assert.equal(doorCalls(srv).length, 0);
});

test("plugin mode: a seat label that differs from its Orca bot sends the bot's name; main.mjs hands the real bot lister to both createSeatlink calls", async () => {
  const b = guestHome({ seats: true });
  const srv = approvalServer();
  const config = JSON.parse(fs.readFileSync(b.cfgFile, "utf8"));
  config.fleets[0].seats[0].seat = "assistant-seat";
  const orca = { listTerminals: async () => [], sendPrompt: async () => ({ accepted: true }), isIdle: async () => true, send: async () => ({ ok: true }) };
  const svc = createSeatlink({
    config: { ...config, channel_keepalive_ms: 0, stream_watch_ms: 0 }, orca, registry: makeRegistry({ orca, file: path.join(tmp(), "registry.json") }),
    state: { getCursor: () => 0, setCursor: () => {}, receipt: () => {} }, host: "testbox", log: () => {}, herdrRunning: () => false,
    fetchImpl: srv.fetchImpl, WebSocketImpl: class { addEventListener() {} send() {} close() {} }, hostIdOptions: { sleep: () => new Promise(() => {}) },
    listBots: async () => ({ ok: true, bots: [OTHER_BOT, ORCA_BOT] }),
  });
  await svc.start();
  for (let i = 0; i < 60; i++) await new Promise((r) => setImmediate(r));
  await svc.stop();
  assert.deepEqual(doorCalls(srv).map(names), [["Juniper"]]);
  const main_ = fs.readFileSync(new URL("../main.mjs", import.meta.url), "utf8");
  assert.equal(main_.match(/createSeatlink\(\{[^}]*listBots: own\.listBots/g)?.length, 2, "both the lock-free and the locked activation");
  assert.match(main_, /listBots: \(\) => listBots\(\{ run: gate\.run, orcaCli: "orca" \}\)/);
});

test("a stalled door returns transport within the cap, and the fetch is aborted; an oversized body is malformed", async () => {
  const k = freshKey();
  let signal;
  const t0 = Date.now();
  const r = await ask(k, { fetchImpl: (url, init) => { signal = init.signal; return new Promise(() => {}); } }, { timeoutMs: 60 });
  assert.deepEqual(r, { ok: false, reason: "transport", retry: true });
  assert.ok(Date.now() - t0 < 2000);
  assert.equal(signal.aborted, true, "the real fetch is told to stop");
  // The cap covers the body too: a body that trickles forever.
  const slow = new ReadableStream({ pull(c) { return new Promise(() => c) } });
  const r2 = await ask(k, { fetchImpl: async () => new Response(slow, { status: 200, headers: { "content-type": "application/json" } }) }, { timeoutMs: 60 });
  assert.equal(r2.reason, "transport");
  const big = JSON.stringify({ ok: true, pad: "x".repeat(20 * 1024) });
  assert.equal((await ask(k, { fetchImpl: async () => json(200, big) })).reason, "malformed");
  const fine = await ask(k, approvalServer());
  assert.equal(fine.ok, true, "an ordinary answer is far under the cap");
});

test("the server's `detail` is shown only when it is one of the contract's field names", async () => {
  const k = freshKey();
  for (const d of ["x", "ts", "nonce", "computer", "bots", "sig", "body"]) {
    assert.equal((await ask(k, approvalServer({ errors: [{ status: 400, body: { error: "bad_request", detail: d } }] }))).detail, d);
  }
  for (const d of ["visit_evil_site", "BOTS", "bots ", 5, null]) {
    assert.equal((await ask(k, approvalServer({ errors: [{ status: 400, body: { error: "bad_request", detail: d } }] }))).detail, null, String(d));
  }
});

test("a name of 41 emoji is accepted by a server that counts UTF-16 units and by one that counts code points", async () => {
  const k = freshKey();
  const srv = approvalServer(); // the fixture counts .length (units): the stricter rule
  const r = await ask(k, srv, { bots: ["😀".repeat(41), "Scout"], computer: "😀".repeat(50) });
  assert.equal(r.ok, true);
  const sent = doorCalls(srv)[0].body;
  assert.ok(sent.bots.every((x) => x.name.length <= 80) && sent.computer.length <= 80);
  assert.ok(Array.from(sent.computer).length <= 80, "and under code-point counting");
});

test("more than 16 bots: 16 are sent and the screen says how many were not", async () => {
  const k = freshKey();
  const many = Array.from({ length: 20 }, (_, i) => `bot${String(i).padStart(2, "0")}`);
  const r = await ask(k, approvalServer(), { bots: many });
  assert.equal(r.sent.bots.length, 16);
  assert.equal(r.sent.omitted, 4);
  assert.match(approvalLines(r).join("\n"), /\(4 more not sent: 16 at most\)/);
});

test("grant-watch with deferApproval: the answer is not waited for; the runner starts serving while the door is still thinking", async () => {
  const b = guestHome();
  let release;
  const gate = new Promise((res) => (release = res));
  const srv = approvalServer();
  const slow = async (url, init) => (String(url).endsWith("/approval-request") ? (await gate, srv.fetchImpl(url, init)) : srv.fetchImpl(url, init));
  const config = JSON.parse(fs.readFileSync(b.cfgFile, "utf8"));
  const res = await resolveGrantedSeats({ config, host: "testbox", fetchImpl: slow, listBots: async () => ({ ok: true, bots: [ORCA_BOT] }), deferApproval: true });
  assert.equal(res.state, "waiting");
  assert.equal(res.approval, null);
  assert.ok(res.approvalPending instanceof Promise);
  assert.match(describe(res), /Waiting for mupot to approve this computer\./, "the first line is today's, at once");
  release();
  const a = await res.approvalPending;
  assert.equal(a.ok, true);
  // and a throwing door never rejects it
  const bad = await resolveGrantedSeats({ config, host: "testbox", fetchImpl: async (u, i) => { if (String(u).endsWith("/approval-request")) throw new Error("boom"); return srv.fetchImpl(u, i); }, listBots: async () => ({ ok: true, bots: [ORCA_BOT] }), deferApproval: true });
  assert.equal((await bad.approvalPending)?.reason, "transport");
});

test("the watch logs the link once when it was already logged in the background, and once when it was not", async () => {
  const b = guestHome();
  const srv = approvalServer();
  const config = JSON.parse(fs.readFileSync(b.cfgFile, "utf8"));
  const deps = { host: "testbox", fetchImpl: srv.fetchImpl, listBots: async () => ({ ok: true, bots: [ORCA_BOT] }), approvals: createApprovalCache() };
  for (const logged of [true, false]) {
    const cur = await resolveGrantedSeats({ config, ...deps, deferApproval: true });
    if (logged) cur.approval = await cur.approvalPending; // the runner logged it and put it on `current`
    const ac = new AbortController();
    let n = 0;
    const logs = [];
    await watchGrants({ config, current: cur, ...deps, log: (l) => logs.push(l), onChange: async () => {}, signal: ac.signal, sleep: async () => { if (++n === 2) ac.abort(); } });
    assert.equal(logs.length, logged ? 0 : 1, `logged=${logged}`);
  }
});

// ── 0.2.6: no refusal is silent ──────────────────────────────────────────────────────────────
// Each refusal says why there is no link and what to do, keeps the admin code as the last resort,
// and the service writes one log line per change of reason. Nothing secret is ever in those lines.

const REFUSALS = {
  unavailable: { reason: "unavailable", status: 503 },
  http_502: { reason: "http_502", status: 502 },
  transport: { reason: "transport" },
  already_enrolled: { reason: "already_enrolled", status: 409 },
  bad_request: { reason: "bad_request", status: 400, detail: "bots" },
  malformed: { reason: "malformed", status: 200 },
  not_available: { reason: "not_available", status: 404 },
  busy: { reason: "busy", status: 429, retryAfter: 45 },
  rate_limited: { reason: "rate_limited", status: 429, retryAfter: null },
  clock: { reason: "clock", status: 401 },
  replay: { reason: "replay", status: 409 },
  no_bot_list: { reason: "no_bot_list" },
  no_bots: { reason: "no_bots" },
  http_418: { reason: "http_418", status: 418 },
};

test("0.2.6 words: every refusal has its own reason and next step, and the admin code stays as the last resort", () => {
  const x = "THE-PUBLIC-CODE";
  const keyFile = "/home/guest/.config/orca-seatlink/host-key.jwk";
  const today = waitingWords("not_enrolled", x);
  const notes = new Map();
  for (const [name, r] of Object.entries(REFUSALS)) {
    for (const service of [false, true]) {
      const w = waitingWordsFor("not_enrolled", x, { ok: false, retry: true, ...r }, { service, keyFile });
      assert.equal(w.what, today.what, name);
      assert.ok(w.todo.startsWith(today.todo), `${name}: the admin code is still the first thing said`);
      assert.ok(w.todo.includes(x), name);
      assert.ok(w.note && w.todo.includes(w.note), name);
      if (!service) notes.set(name, w.note);
    }
  }
  notes.delete("http_502"); // the same words as a 503: both are "server error"
  assert.equal(new Set(notes.values()).size, notes.size, "no two other refusals share one text");
  const n = (r, o) => approvalNote({ ok: false, retry: true, ...REFUSALS[r], ...o }, o?.opts ?? {});
  // server error: 503 and any other 5xx say the same thing, ask again by themselves in the service
  for (const r of ["unavailable", "http_502"]) {
    assert.match(n(r), /could not make an approval link just now \(server error\)/);
    assert.match(n(r), /"approval link: server error"/);
    assert.match(approvalNote({ ok: false, ...REFUSALS[r] }, { service: true }), /Seatlink will ask again by itself/);
    assert.match(approvalNote({ ok: false, ...REFUSALS[r] }), /Run seatlink doctor again in a few minutes/);
  }
  assert.match(approvalNote({ ok: false, ...REFUSALS.transport }, { service: true }), /could not reach mupot.*internet connection.*try again by itself/);
  assert.match(approvalNote({ ok: false, ...REFUSALS.already_enrolled }, { keyFile }), new RegExp(`already has this computer's key but is not accepting it, so it cannot make a link\\. Ask your admin to fix that host, or move ${keyFile.replace(/\./g, "\\.")} aside and run seatlink init again for a new key`));
  assert.match(approvalNote({ ok: false, ...REFUSALS.already_enrolled }), /move this computer's key file aside/);
  assert.match(n("bad_request"), /did not take the approval-link request \(bots\).*Update Seatlink/);
  assert.match(n("malformed"), /not one this seatlink understands.*Update Seatlink/);
  assert.match(n("not_available"), /does not offer approval links yet, or has them switched off.*Send the code to your admin/);
  assert.match(approvalNote({ ok: false, ...REFUSALS.busy }, { service: true }), /seatlink asks again in 45 seconds/);
  assert.match(approvalNote({ ok: false, ...REFUSALS.rate_limited }, { service: true }), /seatlink asks again in a few minutes/);
  assert.match(approvalNote({ ok: false, ...REFUSALS.rate_limited }), /try again in a few minutes/);
  assert.match(n("no_bot_list"), /could not read the list of Orca bots/);
  assert.match(n("http_418"), /does not know \(http_418\).*"approval link: http_418"/);
  // already explained, and unchanged
  assert.match(n("clock"), /clock is right/);
  assert.equal(waitingWordsFor("not_enrolled", x, { ok: false, reason: "code_mismatch" }).mismatch, true);
  assert.equal(approvalNote({ ok: false, reason: "code_mismatch" }).includes(x), false);
  assert.equal(approvalNote({ ok: true }), null);
  assert.equal(approvalNote(null), null);
  // only not_enrolled carries the approval words
  assert.deepEqual(waitingWordsFor("clock", x, { ok: false, ...REFUSALS.unavailable }), waitingWords("clock", x));
});

test("0.2.6 log line: `approval link not made: <reason> (HTTP <status>)`, `approval link not asked: <why>`, once per change of reason", () => {
  assert.equal(approvalLogLine({ ok: false, ...REFUSALS.unavailable }), "approval link not made: unavailable (HTTP 503)");
  assert.equal(approvalLogLine({ ok: false, ...REFUSALS.already_enrolled }), "approval link not made: already_enrolled (HTTP 409)");
  assert.equal(approvalLogLine({ ok: false, ...REFUSALS.transport }), "approval link not made: transport (HTTP none)");
  assert.equal(approvalLogLine({ ok: false, ...REFUSALS.no_bot_list }), "approval link not asked: Orca's bots could not be listed");
  assert.equal(approvalLogLine({ ok: false, ...REFUSALS.no_bots }), "approval link not asked: no Orca bot to name");
  assert.equal(approvalLogLine({ ok: true, url: "https://mupot.mumega.com/x" }), null);
  assert.equal(approvalLogLine(null), null);
  const lines = [];
  const say = makeApprovalReasonLog((l) => lines.push(l));
  const A = { ok: false, ...REFUSALS.unavailable };
  const B = { ok: false, ...REFUSALS.already_enrolled };
  for (const a of [A, A, A, null, A, B, B, A]) say(a);
  assert.deepEqual(lines, ["approval link not made: unavailable (HTTP 503)", "approval link not made: already_enrolled (HTTP 409)", "approval link not made: unavailable (HTTP 503)"]);
  // a link in between resets it: the same refusal after a link is news again
  const lines2 = [];
  const say2 = makeApprovalReasonLog((l) => lines2.push(l));
  for (const a of [A, A, { ok: true, url: "https://x/y" }, A, A]) say2(a);
  assert.equal(lines2.length, 2);
});

test("0.2.6 log lines hold no key, nonce, signature, link or code, whatever the door says", async () => {
  const k = freshKey();
  const priv = JSON.parse(fs.readFileSync(k.file, "utf8")).d;
  const lines = [];
  const say = makeApprovalReasonLog((l) => lines.push(l));
  const refusals = [[400, { error: "bad_request", detail: "sig" }], [401, { error: "unauthorized" }], [404, { error: "not_available" }], [409, { error: "already_enrolled" }], [429, { error: "busy", retry_after: 9 }], [503, { error: "unavailable" }], [500, { error: "boom", nonce: "N0NCE", url: "https://mupot.mumega.com/computers/approve/creq_secret" }]];
  const seen = [];
  for (const [status, body] of refusals) {
    const srv = approvalServer({ errors: [{ status, body }] });
    const a = await ask(k, srv);
    say(a);
    seen.push(srv.calls[0].body);
  }
  const bad = await ask(k, { fetchImpl: async () => { throw new Error(`ECONNRESET ${k.x}`); } });
  say(bad);
  const mism = approvalServer({ mismatchCode: "ABCD-EFGH" });
  say(await ask(k, mism));
  say(await ask(k, approvalServer())); // a link: no line
  const ok = await ask(k, approvalServer());
  assert.equal(ok.ok, true);
  assert.ok(lines.length >= 8, lines.join("\n"));
  const secrets = [priv, k.x, ok.url, ok.code, "ABCD-EFGH", "creq_", "N0NCE", ...seen.flatMap((b) => [b.nonce, b.sig])];
  for (const l of lines) {
    assert.match(l, /^approval link not (made: [a-z0-9_]+ \(HTTP (\d{3}|none)\)|asked: .+)$/, l);
    for (const sec of secrets) assert.ok(!l.includes(sec), `${l} holds ${sec}`);
  }
});

// A service whose door answers 503 three times, then 409 already_enrolled: the log says each
// reason once, not on every retry; the waiting line names the key file; no link text appears.
test("0.2.6 the service (hand-made fleet, no host id): one `approval link not made` line per change of reason, not per retry", async () => {
  const b = guestHome({ seats: true });
  const srv = approvalServer({ registered: {}, errors: [503, 503, 503].map((status) => ({ status, body: { error: "unavailable" } })).concat([{ status: 409, body: { error: "already_enrolled" } }]) });
  const logs = [];
  const orca = { listTerminals: async () => [], sendPrompt: async () => ({ accepted: true }), isIdle: async () => true, send: async () => ({ ok: true }) };
  const config = JSON.parse(fs.readFileSync(b.cfgFile, "utf8"));
  let polls = 0;
  const svc = createSeatlink({
    config: { ...config, channel_keepalive_ms: 0, stream_watch_ms: 0 }, orca, registry: makeRegistry({ orca, file: path.join(tmp(), "registry.json") }),
    state: { getCursor: () => 0, setCursor: () => {}, receipt: () => {} }, host: "testbox", log: (l) => logs.push(l), herdrRunning: () => false,
    fetchImpl: srv.fetchImpl, WebSocketImpl: class { addEventListener() {} send() {} close() {} },
    hostIdOptions: { sleep: () => (++polls <= 6 ? Promise.resolve() : new Promise(() => {})) },
    listBots: async () => ({ ok: true, bots: [OTHER_BOT, ORCA_BOT] }),
  });
  await svc.start();
  for (let i = 0; i < 200; i++) await new Promise((r) => setImmediate(r));
  assert.ok(doorCalls(srv).length >= 4, `the door was asked ${doorCalls(srv).length} times`);
  assert.deepEqual(logs.filter((l) => l.includes("approval link not")), ["approval link not made: unavailable (HTTP 503)", "approval link not made: already_enrolled (HTTP 409)"], logs.join("\n"));
  const enrolled = logs.find((l) => l.includes("not accepting it"));
  assert.ok(enrolled?.includes(b.kf), "the waiting line names this computer's key file");
  assert.ok(!enrolled.includes(b.x), "the log line never holds the admin code");
  assert.ok(enrolled.includes("Run seatlink doctor to see the code to send your admin"), "it says where to read it instead");
  assert.ok(!logs.some((l) => l.includes(b.x)), "no line of the log holds the admin code");
  assert.ok(logs.find((l) => l.includes("server error"))?.includes('"approval link: server error"'));
  await svc.stop();
});

test("0.2.6 the service logs `approval link not asked` when orca bot list fails or throws, once, and nothing is sent", async () => {
  for (const listBots of [async () => ({ ok: false }), async () => { throw new Error("orca down"); }]) {
    const b = guestHome({ seats: true });
    const srv = approvalServer({ registered: {} });
    const logs = [];
    const orca = { listTerminals: async () => [], sendPrompt: async () => ({ accepted: true }), isIdle: async () => true, send: async () => ({ ok: true }) };
    const config = JSON.parse(fs.readFileSync(b.cfgFile, "utf8"));
    let polls = 0;
    const svc = createSeatlink({
      config: { ...config, channel_keepalive_ms: 0, stream_watch_ms: 0 }, orca, registry: makeRegistry({ orca, file: path.join(tmp(), "registry.json") }),
      state: { getCursor: () => 0, setCursor: () => {}, receipt: () => {} }, host: "testbox", log: (l) => logs.push(l), herdrRunning: () => false,
      fetchImpl: srv.fetchImpl, WebSocketImpl: class { addEventListener() {} send() {} close() {} },
      hostIdOptions: { sleep: () => (++polls <= 4 ? Promise.resolve() : new Promise(() => {})) }, listBots,
    });
    await svc.start();
    for (let i = 0; i < 150; i++) await new Promise((r) => setImmediate(r));
    assert.equal(doorCalls(srv).length, 0, "nothing sent while Orca cannot be listed");
    assert.deepEqual(logs.filter((l) => l.includes("approval link not")), ["approval link not asked: Orca's bots could not be listed"], logs.join("\n"));
    await svc.stop();
  }
});

test("0.2.6 grant-watch + runner: the first refusal is logged once and the watch does not repeat it on every poll", async () => {
  const b = guestHome();
  const srv = approvalServer({ errors: [503, 503, 503, 503].map((status) => ({ status, body: { error: "unavailable" } })) });
  const config = JSON.parse(fs.readFileSync(b.cfgFile, "utf8"));
  const deps = { host: "testbox", fetchImpl: srv.fetchImpl, listBots: async () => ({ ok: true, bots: [ORCA_BOT] }), approvals: createApprovalCache() };
  const cur = await resolveGrantedSeats({ config, ...deps, deferApproval: true });
  cur.approval = await cur.approvalPending;
  assert.equal(cur.approval.reason, "unavailable");
  const logs = [];
  const reasonLog = makeApprovalReasonLog((l) => logs.push(l)); // the runner's, shared with the watch
  reasonLog(cur.approval);
  const ac = new AbortController();
  let n = 0;
  await watchGrants({ config, current: cur, ...deps, reasonLog, log: (l) => logs.push(l), onChange: async () => {}, signal: ac.signal, sleep: async () => { if (++n === 4) ac.abort(); } });
  assert.equal(doorCalls(srv).length, 4, "the door was asked again on each poll");
  assert.deepEqual(logs, ["approval link not made: unavailable (HTTP 503)"], logs.join("\n"));
  // a new reason is news; without a shared logger the watch makes its own and still says each change once
  const srv2 = approvalServer({ errors: [{ status: 503, body: { error: "unavailable" } }, { status: 409, body: { error: "already_enrolled" } }] });
  const cur2 = await resolveGrantedSeats({ config, ...deps, fetchImpl: srv2.fetchImpl, approvals: createApprovalCache(), deferApproval: true });
  cur2.approval = await cur2.approvalPending;
  const logs2 = [];
  const ac2 = new AbortController();
  let m = 0;
  await watchGrants({ config, current: cur2, ...deps, fetchImpl: srv2.fetchImpl, approvals: createApprovalCache(), log: (l) => logs2.push(l), onChange: async () => {}, signal: ac2.signal, sleep: async () => { if (++m === 3) ac2.abort(); } });
  assert.deepEqual(logs2.filter((l) => l.startsWith("approval link not")), ["approval link not made: already_enrolled (HTTP 409)"], logs2.join("\n"));
  assert.ok(logs2.some((l) => l.includes("not accepting it") && l.includes(b.kf)));
});

test("0.2.6 init: when the door says already_enrolled and whoami still says not_enrolled, the reason is kept and printed", async () => {
  const b = guestHome();
  let whoamiCalls = 0;
  const srv = approvalServer({ errors: [{ status: 409, body: { error: "already_enrolled" } }] });
  const fetchImpl = async (url, init) => {
    if (String(url).endsWith("/whoami")) whoamiCalls++;
    return srv.fetchImpl(url, init);
  };
  const io = makeTestIo(["", "", "y"]);
  assert.equal(await main(["init", "--no-service"], { io, ...cliDeps(b.home, { fetchImpl }) }), 0, io.text());
  assert.equal(whoamiCalls, 2, "whoami was asked again after the door said already_enrolled");
  const text = io.text();
  assert.match(text, /mupot already has this computer's key but is not accepting it, so it cannot make a link/);
  assert.ok(text.includes(`move ${b.kf} aside and run seatlink init again for a new key`), text);
  assert.ok(text.includes(`Send this code to your admin: ${b.x}`), "the admin code is the last resort, still shown");
  assert.doesNotMatch(text, /Open this link/);
  assert.doesNotMatch(text, /That is all they need from you/, "it does not say that is all when there is more to do");
});

test("0.2.6 init: a 503 from the door says server error and what to do; transport says check the connection", async () => {
  for (const [errors, fetchOver, re] of [
    [[{ status: 503, body: { error: "unavailable" } }], null, /could not make an approval link just now \(server error\).*Run seatlink doctor again in a few minutes.*"approval link: server error"/],
    [[], async () => { throw new Error("ECONNRESET"); }, /could not reach mupot to ask for an approval link.*internet connection/],
  ]) {
    const b = guestHome();
    const srv = approvalServer({ errors });
    const fetchImpl = fetchOver ? async (url, init) => (String(url).endsWith("/approval-request") ? fetchOver() : srv.fetchImpl(url, init)) : srv.fetchImpl;
    const io = makeTestIo(["", "", "y"]);
    assert.equal(await main(["init", "--no-service"], { io, ...cliDeps(b.home, { fetchImpl }) }), 0, io.text());
    assert.match(io.text(), re);
    assert.ok(io.text().includes(`Send this code to your admin: ${b.x}`));
  }
});

test("0.2.6 doctor prints the same words as init for already_enrolled, with and without bots in the config", async () => {
  for (const seats of [false, true]) {
    const b = guestHome({ seats });
    const srv = approvalServer({ errors: [{ status: 409, body: { error: "already_enrolled" } }] });
    const io = makeTestIo();
    assert.equal(await main(["doctor"], { io, ...cliDeps(b.home, { fetchImpl: srv.fetchImpl }) }), 1, io.text());
    const text = io.text();
    assert.match(text, /mupot already has this computer's key but is not accepting it, so it cannot make a link/, `seats=${seats}`);
    assert.ok(text.includes(`move ${b.kf} aside and run seatlink init again for a new key`), `seats=${seats}: ${text}`);
    assert.ok(text.includes(b.x), "and the admin code");
  }
  // and a server error
  const d = guestHome({ seats: true });
  const io = makeTestIo();
  await main(["doctor"], { io, ...cliDeps(d.home, { fetchImpl: approvalServer({ errors: [{ status: 503, body: { error: "unavailable" } }] }).fetchImpl }) });
  assert.match(io.text(), /\(server error\)/);
});

test("0.2.6 doctor, Orca down: it says no link was asked and why, instead of the bare admin text", async () => {
  const b = guestHome({ seats: true });
  const srv = approvalServer();
  const down = async () => ({ ok: false, code: 1, stdout: "", stderr: "orca is not running" });
  const io = makeTestIo();
  await main(["doctor"], { io, ...cliDeps(b.home, { fetchImpl: srv.fetchImpl, run: down }) });
  assert.equal(doorCalls(srv).length, 0);
  assert.match(io.text(), /could not read the list of Orca bots/);
});

// ── 0.2.6 fix round 1: a log or a note never holds the admin enrollment code ─────────────────
// The code (this computer's public key) stays on the screen where a person reads it (init,
// doctor). A log line, a refusal note and a "reason" line say in words what is wrong instead.

const piecesOf = (x) => [x, x.slice(0, 8), x.slice(-8), x.slice(0, 16), x.slice(-16)];

test("0.2.6 no log line on any refusal path holds the admin code, a piece of it, a hash of it, or the key", async () => {
  const k = freshKey();
  const priv = JSON.parse(fs.readFileSync(k.file, "utf8")).d;
  const hashes = [crypto.createHash("sha256").update(k.x).digest("hex"), crypto.createHash("sha256").update(k.x).digest("base64url"), computerCode("mumega", k.x)];
  const secrets = [...piecesOf(k.x), priv, ...hashes];
  const logs = [];
  const log = (l) => logs.push(l);
  const orca = { listTerminals: async () => [], sendPrompt: async () => ({ accepted: true }), isIdle: async () => true, send: async () => ({ ok: true }) };
  const names = [...Object.keys(REFUSALS), "none", "code_mismatch"];
  const refusalFor = (n) => (n === "none" ? null : n === "code_mismatch" ? { ok: false, reason: "code_mismatch", retry: false, status: 200 } : { ok: false, retry: true, ...REFUSALS[n] });
  // 1. the service (hand-made fleet, no host id): every refusal, through the real waiting line
  for (const n of names) {
    const b = guestHome({ seats: true });
    // The guest's own key and file are what the service signs with; the secrets above are searched for in ITS key too.
    const own = [...piecesOf(b.x), JSON.parse(fs.readFileSync(b.kf, "utf8")).d, computerCode("mumega", b.x)];
    secrets.push(...own);
    const config = JSON.parse(fs.readFileSync(b.cfgFile, "utf8"));
    let polls = 0;
    const svc = createSeatlink({
      config: { ...config, channel_keepalive_ms: 0, stream_watch_ms: 0 }, orca, registry: makeRegistry({ orca, file: path.join(tmp(), "registry.json") }),
      state: { getCursor: () => 0, setCursor: () => {}, receipt: () => {} }, host: "testbox", log, herdrRunning: () => false,
      fetchImpl: approvalServer({ registered: {} }).fetchImpl, WebSocketImpl: class { addEventListener() {} send() {} close() {} },
      hostIdOptions: { sleep: () => (++polls <= 2 ? Promise.resolve() : new Promise(() => {})) },
      approvals: { ask: async () => refusalFor(n) }, listBots: async () => ({ ok: true, bots: [ORCA_BOT] }),
    });
    await svc.start();
    for (let i = 0; i < 80; i++) await new Promise((r) => setImmediate(r));
    await svc.stop();
  }
  // 2. the grant watch / headless runner's line (describe) for every refusal, and the reason line
  const g = guestHome();
  secrets.push(...piecesOf(g.x), JSON.parse(fs.readFileSync(g.kf, "utf8")).d, computerCode("mumega", g.x));
  for (const n of names) {
    const res = { state: "waiting", reason: "not_enrolled", retry: true, code: g.x, keyFile: g.kf, approval: refusalFor(n) };
    log(describe(res));
    makeApprovalReasonLog(log)(refusalFor(n));
  }
  // 3. the real watch loop against a door that refuses, and a real door that says already_enrolled
  const srv = approvalServer({ errors: [{ status: 409, body: { error: "already_enrolled" } }, { status: 503, body: { error: "unavailable" } }] });
  const cfg = JSON.parse(fs.readFileSync(g.cfgFile, "utf8"));
  const deps = { host: "testbox", fetchImpl: srv.fetchImpl, listBots: async () => ({ ok: true, bots: [ORCA_BOT] }), approvals: createApprovalCache() };
  const cur = await resolveGrantedSeats({ config: cfg, ...deps });
  log(describe(cur));
  const ac = new AbortController();
  let n = 0;
  await watchGrants({ config: cfg, current: cur, ...deps, log, onChange: async () => {}, signal: ac.signal, sleep: async () => { if (++n === 3) ac.abort(); } });
  // The paths above really wrote lines, with the reasons in words.
  assert.ok(logs.length > 20, `${logs.length} lines`);
  assert.ok(logs.some((l) => l.includes("Run seatlink doctor to see the code to send your admin")), "the words say where to read the code");
  assert.ok(logs.some((l) => l.includes("not accepting it")), "and the reason is in the line");
  for (const l of logs) for (const sec of secrets) assert.ok(!l.includes(sec), `a log line holds ${sec.slice(0, 6)}…: ${l}`);
  // and nothing else in the log looks like a key: a 43-character base64url run
  for (const l of logs) assert.doesNotMatch(l, /[A-Za-z0-9_-]{43}/, l);
});

test("0.2.6 refusal notes and log-side words never hold the code; the screen still can (init, doctor)", () => {
  const x = "THE-PUBLIC-CODE-0123456789abcdefghijklmnopqrstuvwxyz";
  for (const [name, r] of Object.entries(REFUSALS)) {
    const approval = { ok: false, retry: true, ...r };
    assert.ok(!(approvalNote(approval, { keyFile: "/k/host-key.jwk" }) ?? "").includes(x), `${name}: the note`);
    const forLog = waitingWordsFor("not_enrolled", null, approval, { service: true, keyFile: "/k/host-key.jwk" });
    assert.ok(!JSON.stringify(forLog).includes("null"), `${name}: no stray null`);
    assert.ok(forLog.todo.includes("Run seatlink doctor to see the code to send your admin"), name);
    // the screen: the code is the admin fallback, kept
    assert.ok(waitingWordsFor("not_enrolled", x, approval).todo.includes(x), `${name}: the screen keeps it`);
  }
  for (const reason of ["not_enrolled", "not_available", "ambiguous_key"]) {
    assert.ok(!JSON.stringify(waitingWords(reason, null)).includes("null"), reason);
    assert.ok(JSON.stringify(waitingWords(reason, x)).includes(x), reason);
  }
  // a key file's path is shown, never its contents
  const w = waitingWordsFor("not_enrolled", null, { ok: false, reason: "already_enrolled" }, { keyFile: "/home/guest/.config/orca-seatlink/host-key.jwk" });
  assert.ok(w.note.includes("/home/guest/.config/orca-seatlink/host-key.jwk"));
});
