// v2 orca_bot_id approval requests, whoami orca_bot_id/stopped/handback parsing,
// exact orca_bot_id grant matching, and 5-minute continuous local bot discovery.
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  APPROVAL_SIG_DOMAIN,
  APPROVAL_REQUEST_SIG_DOMAIN_V2,
  acceptUrl,
  approvalBots,
  approvalBotSpecs,
  canonicalApprovalMessage,
  canonicalApprovalMessageV2,
  computerCode,
  createApprovalCache,
  requestApproval,
} from "../lib/approval-link.mjs";
import {
  ORCA_BOT_ID_RE,
  handbackEnabled,
  orcaBotIdOf,
  parseGranted,
  parseStopped,
  whoamiByKey,
} from "../lib/host-identity.mjs";
import { MANAGED_BY, matchGrants, withGrantedSeats } from "../lib/grant-seats.mjs";
import {
  DISCOVERY_INTERVAL_MS,
  describe as describeGrants,
  discoverableBots,
  resolveGrantedSeats,
  watchGrants,
} from "../lib/grant-watch.mjs";
import { createHostKey } from "../lib/setup/hostkey.mjs";
import { loadHostKey } from "../lib/channel.mjs";
import { makeTestIo } from "../lib/setup/io.mjs";
import { main as cliMain } from "../lib/setup/cli.mjs";
import { unwokenBots, watchGrantReload } from "../lib/grant-reload.mjs";
import { approvalServer, contractBytes, contractBytesV2 } from "./fixtures/approval-server.mjs";

const API = "https://pot.example";
const TENANT = "example-tenant";
const HOST_ID = "11111111-2222-4333-8444-555555555555";
const AGENT_ALPHA = "aaaaaaaa-0000-4000-8000-000000000001";
const AGENT_BETA = "aaaaaaaa-0000-4000-8000-000000000002";
const AGENT_GAMMA = "aaaaaaaa-0000-4000-8000-000000000003";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "seatlink-v2-"));
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function freshKey() {
  const dir = tmp();
  const file = path.join(dir, "host-key.jwk");
  const x = createHostKey(file);
  return { dir, file, x, key: loadHostKey(file) };
}

function makeConfig(keyFile, seats = []) {
  return {
    config_version: 1,
    serve: "headless",
    serve_lock: true,
    mupot_api_url: API,
    mupot_tenant: TENANT,
    fleets: [{
      name: "seatlink-example-host",
      managed_by: MANAGED_BY,
      host: "example-host",
      mode: "live",
      transport: "channel",
      auth_mode: "oauth-harness",
      host_key_file: keyFile,
      seats,
    }],
  };
}

// ── 1. lib/approval-link.mjs: v2 signing, dedup by orca_bot_id, v1 fallback, acceptUrl ────────

test("v2 signing: domain tag, canonical per-bot lines with orca_bot_id, and sig_version: 2", async () => {
  assert.equal(APPROVAL_SIG_DOMAIN, "seat-events-approval-request:v1");
  assert.equal(APPROVAL_REQUEST_SIG_DOMAIN_V2, "seat-events-approval-request:v2");

  const args = {
    tenant: TENANT,
    x: "PUBKEY_X",
    ts: 1700000000,
    nonce: "n".repeat(24),
    computer: "example-host",
    bots: [
      { name: "bot-alpha", agent_id: AGENT_ALPHA, orca_bot_id: "bot-id-1" },
      { name: "bot-beta", agent_id: null, orca_bot_id: null },
    ],
  };
  const want = [
    "seat-events-approval-request:v2",
    TENANT,
    "PUBKEY_X",
    "1700000000",
    "n".repeat(24),
    "example-host",
    "2",
    `bot-alpha\t${AGENT_ALPHA}\tbot-id-1`,
    "bot-beta\t\t",
  ].join("\n");
  assert.equal(canonicalApprovalMessageV2(args).toString("utf8"), want);
  assert.equal(canonicalApprovalMessage({ ...args, sigVersion: 2 }).toString("utf8"), want);
  assert.equal(contractBytesV2(args).toString("utf8"), want);

  const k = freshKey();
  const srv = approvalServer({ tenant: TENANT, publicOrigin: API });
  const r = await requestApproval({
    api: API,
    tenant: TENANT,
    key: k.key,
    computer: "example-host",
    bots: [
      { name: "bot-beta", agent_id: null, orca_bot_id: "bot-id-2" },
      { name: "bot-alpha", agent_id: null, orca_bot_id: "bot-id-1" },
    ],
    fetchImpl: srv.fetchImpl,
  });
  assert.equal(r.ok, true);
  assert.equal(r.sigVersion, 2);
  assert.equal(srv.calls.length, 1);
  const sent = srv.calls[0].body;
  assert.equal(sent.sig_version, 2);
  assert.deepEqual(Object.keys(sent).sort(), ["bots", "computer", "nonce", "sig", "sig_version", "ts", "x"]);
  assert.deepEqual(sent.bots, [
    { name: "bot-alpha", agent_id: null, orca_bot_id: "bot-id-1" },
    { name: "bot-beta", agent_id: null, orca_bot_id: "bot-id-2" },
  ]);
  assert.ok(
    crypto.verify(
      null,
      contractBytesV2({ tenant: TENANT, ...sent }),
      crypto.createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: k.x }, format: "jwk" }),
      Buffer.from(sent.sig, "base64url"),
    ),
  );
  assert.equal(r.code, computerCode(TENANT, k.x));
});

test("approvalBots: validates orca_bot_id and deduplicates by orca_bot_id allowing duplicate display names", () => {
  assert.equal(ORCA_BOT_ID_RE.test("A"), true);
  assert.equal(ORCA_BOT_ID_RE.test("a" + "b".repeat(127)), true);
  assert.equal(ORCA_BOT_ID_RE.test("a" + "b".repeat(128)), false);
  assert.equal(ORCA_BOT_ID_RE.test("-bad"), false);
  assert.equal(ORCA_BOT_ID_RE.test("_bad"), false);
  assert.equal(ORCA_BOT_ID_RE.test("bad/id"), false);
  assert.equal(ORCA_BOT_ID_RE.test("bad id"), false);

  const list = approvalBots([
    { name: "SharedName", orca_bot_id: "bot-2" },
    { name: "SharedName", orca_bot_id: "bot-1" },
    { name: "DuplicateIdDifferentName", orca_bot_id: "bot-1" },
    { name: "InvalidIdBot", orca_bot_id: "../etc/passwd" },
    { name: "invalididbot", orca_bot_id: "-leading-dash" },
  ]);
  assert.deepEqual(list, [
    { name: "InvalidIdBot", agent_id: null, orca_bot_id: null },
    { name: "SharedName", agent_id: null, orca_bot_id: "bot-1" },
    { name: "SharedName", agent_id: null, orca_bot_id: "bot-2" },
  ]);

  const specs = approvalBotSpecs({
    seats: [],
    listed: {
      ok: true,
      bots: [
        { id: "bot-1", name: "SharedName", agent: "claude", paused: false },
        { id: "bot-2", name: "SharedName", agent: "codex", paused: false },
      ],
    },
  });
  assert.deepEqual(specs, [
    { name: "SharedName", agent_id: null, orca_bot_id: "bot-1" },
    { name: "SharedName", agent_id: null, orca_bot_id: "bot-2" },
  ]);
});

test("v2 auto-fallback to v1 on older servers (400 body / sig_version / unsupported_sig_version), deduping names for v1", async () => {
  const k = freshKey();

  // Case 1: real v1 server rejecting unknown top-level key sig_version with 400 detail: "body"
  const v1Srv = approvalServer({ tenant: TENANT, publicOrigin: API, v1Only: true });
  const r1 = await requestApproval({
    api: API,
    tenant: TENANT,
    key: k.key,
    computer: "example-host",
    bots: [
      { name: "SharedName", agent_id: null, orca_bot_id: "bot-1" },
      { name: "SharedName", agent_id: null, orca_bot_id: "bot-2" },
      { name: "bot-alpha", agent_id: null, orca_bot_id: "bot-3" },
    ],
    fetchImpl: v1Srv.fetchImpl,
  });
  assert.equal(r1.ok, true);
  assert.equal(r1.sigVersion, 1);
  assert.equal(v1Srv.calls.length, 2, "first v2, then automatic v1 fallback");
  assert.equal(v1Srv.calls[0].body.sig_version, 2);
  assert.equal("sig_version" in v1Srv.calls[1].body, false);
  assert.deepEqual(v1Srv.calls[1].body.bots, [
    { name: "bot-alpha", agent_id: null },
    { name: "SharedName", agent_id: null },
  ], "v1 fallback strips orca_bot_id and deduplicates names");
  assert.ok(
    crypto.verify(
      null,
      contractBytes({ tenant: TENANT, ...v1Srv.calls[1].body }),
      crypto.createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: k.x }, format: "jwk" }),
      Buffer.from(v1Srv.calls[1].body.sig, "base64url"),
    ),
  );

  // Case 2: server returning explicit sig_version / unsupported_sig_version 400 errors
  for (const errBody of [
    { error: "bad_request", detail: "sig_version" },
    { error: "unsupported_sig_version" },
    { error: "invalid_sig_version" },
    { error: "bad_request", message: "unsupported signature version 2" },
  ]) {
    const srv = approvalServer({
      tenant: TENANT,
      publicOrigin: API,
      errors: [{ status: 400, body: errBody }],
    });
    const r = await requestApproval({
      api: API,
      tenant: TENANT,
      key: k.key,
      computer: "example-host",
      bots: [{ name: "bot-alpha", agent_id: null, orca_bot_id: "bot-1" }],
      fetchImpl: srv.fetchImpl,
    });
    assert.equal(r.ok, true, JSON.stringify(errBody));
    assert.equal(r.sigVersion, 1, JSON.stringify(errBody));
    assert.equal(srv.calls.length, 2, JSON.stringify(errBody));
    assert.equal(srv.calls[0].body.sig_version, 2);
    assert.equal("sig_version" in srv.calls[1].body, false);
  }

  // Case 3: unrelated 400 (detail: "computer") must NOT trigger v1 fallback
  const badSrv = approvalServer({
    tenant: TENANT,
    publicOrigin: API,
    errors: [{ status: 400, body: { error: "bad_request", detail: "computer" } }],
  });
  const badRes = await requestApproval({
    api: API,
    tenant: TENANT,
    key: k.key,
    computer: "example-host",
    bots: [{ name: "bot-alpha", agent_id: null, orca_bot_id: "bot-1" }],
    fetchImpl: badSrv.fetchImpl,
  });
  assert.deepEqual(badRes, { ok: false, reason: "bad_request", retry: false, detail: "computer", status: 400 });
  assert.equal(badSrv.calls.length, 1);

  // Case 4: explicit sigVersion: 2 fails closed instead of downgrading to v1
  const pinnedSrv = approvalServer({ tenant: TENANT, publicOrigin: API, v1Only: true });
  const pinnedRes = await requestApproval({
    api: API,
    tenant: TENANT,
    key: k.key,
    computer: "example-host",
    bots: [{ name: "bot-alpha", agent_id: null, orca_bot_id: "bot-1" }],
    sigVersion: 2,
    fetchImpl: pinnedSrv.fetchImpl,
  });
  assert.deepEqual(pinnedRes, { ok: false, reason: "bad_request", retry: false, detail: "body", status: 400 });
  assert.equal(pinnedSrv.calls.length, 1, "explicit sigVersion: 2 must not downgrade to v1");
});

test("createApprovalCache: aligns v1 deduplicated fingerprint when >16 bots have duplicate display names", async () => {
  const k = freshKey();
  const srv = approvalServer({ tenant: TENANT, publicOrigin: API, v1Only: true });
  const cache = createApprovalCache();
  // 16 bots with 2 duplicate display names -> 14 unique v1 names; bot #17 ("Zeta1" vs "Zeta2") enters v1's 16-bot cap
  const base16 = [
    { name: "DupA", orca_bot_id: "bot-01" },
    { name: "DupA", orca_bot_id: "bot-02" },
    { name: "DupB", orca_bot_id: "bot-03" },
    { name: "DupB", orca_bot_id: "bot-04" },
    ...Array.from({ length: 12 }, (_, i) => ({ name: `Name${String(i).padStart(2, "0")}`, orca_bot_id: `bot-${String(i + 5).padStart(2, "0")}` })),
  ];
  const r1 = await cache.ask({
    api: API,
    tenant: TENANT,
    key: k.key,
    computer: "example-host",
    bots: [...base16, { name: "Zeta1", orca_bot_id: "bot-17" }],
    fetchImpl: srv.fetchImpl,
  });
  assert.equal(r1.ok, true);
  assert.equal(r1.sigVersion, 1);
  assert.ok(r1.sent.bots.includes("Zeta1"));

  const r2 = await cache.ask({
    api: API,
    tenant: TENANT,
    key: k.key,
    computer: "example-host",
    bots: [...base16, { name: "Zeta2", orca_bot_id: "bot-17" }],
    fetchImpl: srv.fetchImpl,
  });
  assert.equal(r2.ok, true);
  assert.equal(r2.sigVersion, 1);
  assert.ok(r2.sent.bots.includes("Zeta2"), "cache must miss when >16th bot changes the v1 deduplicated set");
  assert.notEqual(r2.url, r1.url);
});

test("acceptUrl: enforces exact pinned origin, exact path, HTTPS, and strictly rejects query strings and fragments", async () => {
  const pathStr = "/computers/approve/creq_0123456789abcdef0123456789abcdef";
  assert.equal(acceptUrl(`${API}${pathStr}`, pathStr, API), `${API}${pathStr}`);
  for (const bad of [
    `${API}${pathStr}?company_slug=acme`,
    `${API}${pathStr}?`,
    `${API}${pathStr}#frag`,
    `${API}${pathStr}#`,
    `http://pot.example${pathStr}`,
    `https://other.example${pathStr}`,
    `${API}/computers/approve/creq_ffffffffffffffffffffffffffffffff`,
    `https://user:pw@pot.example${pathStr}`,
  ]) {
    assert.equal(acceptUrl(bad, pathStr, API), null, bad);
  }

  // End-to-end: server returning a URL with query string is rejected as malformed
  const k = freshKey();
  const qRes = await requestApproval({
    api: API,
    tenant: TENANT,
    key: k.key,
    computer: "example-host",
    bots: [{ name: "bot-alpha", agent_id: null, orca_bot_id: "bot-1" }],
    fetchImpl: async () => json(200, {
      ok: true,
      request_id: "creq_0123456789abcdef0123456789abcdef",
      path: pathStr,
      url: `${API}${pathStr}?company_slug=acme`,
      code: computerCode(TENANT, k.x),
      expires_at: new Date(Date.now() + 3600_000).toISOString(),
      created: true,
    }),
  });
  assert.equal(qRes.ok, false);
  assert.equal(qRes.reason, "malformed");
});

// ── 2. lib/host-identity.mjs: whoami parsing (v1 omitted + v2 populated, fail-closed handback) ──

test("whoami parsing: v1 omitted fields stay backward-compatible; v2 orca_bot_id/stopped/handback parsed cleanly with fail-closed handback helper", async () => {
  const k = freshKey();

  // v1 server omitting orca_bot_id, handback, and stopped
  const v1 = await whoamiByKey({
    api: API,
    tenant: TENANT,
    key: k.key,
    fetchImpl: async () => json(200, {
      ok: true,
      agent_id: HOST_ID,
      tenant: TENANT,
      granted: [{ agent_id: AGENT_ALPHA, slug: "alpha", name: "Alpha", runtime: "claude (Orca bot Alpha)" }],
    }),
  });
  assert.equal(v1.ok, true);
  assert.deepEqual(v1.granted, [{ agent_id: AGENT_ALPHA, slug: "alpha", name: "Alpha", runtime: "claude (Orca bot Alpha)" }]);
  assert.equal("stopped" in v1, false);
  assert.equal(orcaBotIdOf(v1.granted[0]), null);
  assert.equal(handbackEnabled(v1.granted[0]), false, "fail-closed default false when omitted");

  // v2 server populating orca_bot_id, handback, and stopped[].orca_bot_id
  const v2 = await whoamiByKey({
    api: API,
    tenant: TENANT,
    key: k.key,
    fetchImpl: async () => json(200, {
      ok: true,
      agent_id: HOST_ID,
      tenant: TENANT,
      granted: [
        { agent_id: AGENT_ALPHA, slug: "alpha", name: "Alpha", runtime: "claude", orca_bot_id: "bot-alpha", handback: true },
        { agent_id: AGENT_BETA, slug: "beta", name: "Beta", runtime: "codex", orca_bot_id: "bot-beta", handback: false },
        { agent_id: AGENT_GAMMA, slug: "gamma", name: "Gamma", runtime: "codex", orca_bot_id: "../bad", handback: "yes" },
      ],
      stopped: [
        { agent_id: "bbbbbbbb-0000-4000-8000-000000000001", stopped_at: "2026-12-20T00:00:00Z", orca_bot_id: "bot-stopped-1" },
        { agent_id: "bbbbbbbb-0000-4000-8000-000000000002", stopped_at: "2026-12-20T01:00:00Z", orca_bot_id: "-invalid" },
        { agent_id: "bbbbbbbb-0000-4000-8000-000000000003", stopped_at: "2026-12-20T02:00:00Z" },
      ],
    }),
  });
  assert.equal(v2.ok, true);
  assert.equal(v2.granted.length, 3);
  assert.equal(orcaBotIdOf(v2.granted[0]), "bot-alpha");
  assert.equal(handbackEnabled(v2.granted[0]), true);
  assert.equal(orcaBotIdOf(v2.granted[1]), "bot-beta");
  assert.equal(handbackEnabled(v2.granted[1]), false);
  assert.equal(orcaBotIdOf(v2.granted[2]), null, "malformed orca_bot_id dropped");
  assert.equal(v2.granted[2].orca_bot_id_invalid, true, "malformed non-null orca_bot_id marked invalid instead of collapsing to legacy null");
  assert.equal("orca_bot_id_invalid" in v1.granted[0], false, "omitted orca_bot_id stays legacy unbound");
  assert.equal(handbackEnabled(v2.granted[2]), false, "non-boolean handback fails closed to false");
  assert.equal(parseGranted([{ agent_id: AGENT_ALPHA, handback: "true" }])[0].handback, undefined);

  // Non-null malformed orca_bot_id parsed through parseGranted NEVER falls back to legacy name matching in matchGrants
  for (const badVal of ["../bad", "-leading-dash", "", "a".repeat(129), 12345, { id: "bot-alpha" }, true]) {
    const parsed = parseGranted([{ agent_id: AGENT_ALPHA, slug: "alpha", name: "Alpha", runtime: "claude (Orca bot Alpha)", orca_bot_id: badVal }]);
    assert.equal(parsed[0].orca_bot_id_invalid, true, `badVal=${JSON.stringify(badVal)}`);
    assert.equal("orca_bot_id" in parsed[0], false);
    const m = matchGrants(parsed, [{ id: "bot-alpha", name: "Alpha", agent: "claude", paused: false }], { keep: new Map([[AGENT_ALPHA, "bot-alpha"]]) });
    assert.deepEqual(m.matched, [], `badVal=${JSON.stringify(badVal)} must never fall back to legacy matching`);
    assert.deepEqual(m.unmatched.map((a) => a.agent_id), [AGENT_ALPHA]);
  }
  // Explicit null orca_bot_id still allows legacy matching
  const explicitNull = parseGranted([{ agent_id: AGENT_ALPHA, slug: "alpha", name: "Alpha", runtime: "", orca_bot_id: null }]);
  assert.equal("orca_bot_id_invalid" in explicitNull[0], false);
  assert.equal(matchGrants(explicitNull, [{ id: "bot-alpha", name: "Alpha", agent: "claude", paused: false }]).matched.length, 1);

  assert.equal(v2.stopped.length, 3);
  assert.equal(v2.stopped[0].orca_bot_id, "bot-stopped-1");
  assert.equal(orcaBotIdOf(v2.stopped[0]), "bot-stopped-1");
  assert.equal("orca_bot_id" in v2.stopped[1], false);
  assert.equal(orcaBotIdOf(v2.stopped[1]), null);
  assert.equal("orca_bot_id" in v2.stopped[2], false);
  assert.equal(orcaBotIdOf(v2.stopped[2]), null);

  // parseStopped accepts >64 durable stop entries
  const manyStopped = Array.from({ length: 100 }, (_, i) => ({
    agent_id: `cccccccc-0000-4000-8000-${String(i).padStart(12, "0")}`,
    stopped_at: "2026-12-20T00:00:00Z",
    orca_bot_id: `bot-stop-${i}`,
  }));
  assert.equal(parseStopped(manyStopped).length, 100);
});

// ── 3. lib/grant-seats.mjs: exact orca_bot_id matching vs unmatched vs legacy null fallback ──

test("matchGrants: non-null orca_bot_id matches strictly by bot.id, survives rename, and NEVER falls back by name/keep/runtime", () => {
  const localBots = [
    { id: "bot-alpha", name: "Totally-Renamed-Bot", agent: "claude", paused: false },
    { id: "bot-decoy", name: "Beta", agent: "codex", paused: false },
    { id: "bot-legacy", name: "Gamma", agent: "claude", paused: false },
  ];

  // Bound grant whose bot was renamed locally: matches strictly by bot.id, even if keep points elsewhere
  const boundRenamed = {
    agent_id: AGENT_ALPHA,
    slug: "alpha",
    name: "Alpha",
    runtime: "claude (Orca bot Beta)",
    orca_bot_id: "bot-alpha",
  };
  // Bound grant whose bot was deleted locally: MUST be explicit unmatched even though local bot "Beta" matches name/runtime/keep
  const boundMissing = {
    agent_id: AGENT_BETA,
    slug: "beta",
    name: "Beta",
    runtime: "codex (Orca bot Beta)",
    orca_bot_id: "bot-deleted",
  };
  // Legacy unbound grant (orca_bot_id === null): uses keep/runtime/name-slug fallback
  const legacyNull = {
    agent_id: AGENT_GAMMA,
    slug: "gamma",
    name: "Gamma",
    runtime: "",
    orca_bot_id: null,
  };

  const keep = new Map([
    [AGENT_ALPHA, "bot-decoy"],
    [AGENT_BETA, "bot-decoy"],
  ]);
  const res = matchGrants([boundRenamed, boundMissing, legacyNull], localBots, { keep });
  assert.deepEqual(
    res.matched.map((m) => [m.agent.agent_id, m.bot.id]),
    [[AGENT_ALPHA, "bot-alpha"], [AGENT_GAMMA, "bot-legacy"]],
  );
  assert.deepEqual(res.ambiguous, []);
  assert.deepEqual(res.unmatched.map((a) => a.agent_id), [AGENT_BETA], "missing bound bot stays explicit unmatched, never guesses Beta");

  // Malformed non-null orca_bot_id fails closed into unmatched (never falls back to name)
  const malformedBound = { agent_id: "a-bad", slug: "beta", name: "Beta", runtime: "", orca_bot_id: "../bad" };
  const badRes = matchGrants([malformedBound], localBots);
  assert.deepEqual(badRes.matched, []);
  assert.deepEqual(badRes.unmatched.map((a) => a.agent_id), ["a-bad"]);

  // Authoritative bound agent cannot be DoS'd by a legacy unbound agent with a colliding display name
  const boundWins = matchGrants(
    [
      { agent_id: AGENT_ALPHA, slug: "alpha", name: "Alpha", runtime: "", orca_bot_id: "bot-decoy" },
      { agent_id: AGENT_BETA, slug: "beta", name: "Beta", runtime: "", orca_bot_id: null },
    ],
    localBots,
  );
  assert.deepEqual(boundWins.matched.map((m) => [m.agent.agent_id, m.bot.id]), [[AGENT_ALPHA, "bot-decoy"]]);
  assert.deepEqual(boundWins.ambiguous.map((x) => x.agent.agent_id), [AGENT_BETA]);

  // Two bound agents claiming the same orca_bot_id: fail closed (both ambiguous), AND a third legacy
  // unbound agent with the same display name must NOT pick up the contested bot
  const doubleBound = matchGrants(
    [
      { agent_id: AGENT_ALPHA, slug: "alpha", name: "Alpha", runtime: "", orca_bot_id: "bot-decoy" },
      { agent_id: AGENT_BETA, slug: "beta", name: "Beta", runtime: "", orca_bot_id: "bot-decoy" },
      { agent_id: AGENT_GAMMA, slug: "beta", name: "Beta", runtime: "", orca_bot_id: null },
    ],
    localBots,
  );
  assert.deepEqual(doubleBound.matched, [], "legacy unbound grant cannot steal a contested bound bot");
  assert.deepEqual(doubleBound.ambiguous.map((x) => x.agent.agent_id).sort(), [AGENT_ALPHA, AGENT_BETA, AGENT_GAMMA]);

  // withGrantedSeats wires bound renamed bot into in-memory seats and leaves missing bound bot unmatched
  const k = freshKey();
  const cfg = makeConfig(k.file);
  const wired = withGrantedSeats(cfg, {
    host: "example-host",
    hostAgentId: HOST_ID,
    granted: [boundRenamed, boundMissing],
    bots: localBots,
  });
  assert.deepEqual(wired.config.fleets[0].seats.map((s) => [s.mupot_agent_id, s.bot_id]), [[AGENT_ALPHA, "bot-alpha"]]);
  assert.deepEqual(wired.unmatched.map((a) => a.agent_id), [AGENT_BETA]);
  assert.match(
    describeGrants({ state: "approved", granted: [boundMissing], added: [], ambiguous: [], unmatched: [boundMissing], botsListed: true }),
    /no Orca bot here has id "bot-deleted"/,
  );
});

// ── 4. lib/grant-watch.mjs: 5m continuous discovery, reconciliation + onChange, zero-grant discovery, stopped-bot rename protection ──

test("continuous discovery: idle polls make zero network calls; delta opens v2 add_bots, reconciles via whoami, and triggers onChange restart", async () => {
  assert.equal(DISCOVERY_INTERVAL_MS, 4 * 60_000);

  const k = freshKey();
  const cfg = makeConfig(k.file);
  const srv = approvalServer({ tenant: TENANT, publicOrigin: API, registered: { [k.x]: HOST_ID }, allowAddBots: true });
  srv.whoami.grant(HOST_ID, {
    agent_id: AGENT_ALPHA,
    slug: "alpha",
    name: "Alpha",
    runtime: "claude",
    orca_bot_id: "bot-alpha",
    handback: false,
  });

  let localBots = [
    { id: "bot-alpha", name: "Alpha", agent: "claude", paused: false },
    { id: "bot-paused", name: "PausedBot", agent: "codex", paused: true },
  ];
  const listBots = async () => ({ ok: true, bots: localBots });
  const deps = { config: cfg, host: "example-host", fetchImpl: srv.fetchImpl, listBots, approvals: createApprovalCache() };

  const current = await resolveGrantedSeats(deps);
  assert.equal(current.state, "approved");
  assert.deepEqual(current.added, ["Alpha"]);

  const doorCallsBefore = srv.calls.length;
  const whoamiCallsBefore = srv.whoami.calls.length;
  const slept = [];
  const logs = [];
  const discoveries = [];
  let changedRes = null;
  const ac = new AbortController();
  let tick = 0;

  await watchGrants({
    ...deps,
    current,
    log: (l) => logs.push(l),
    signal: ac.signal,
    firstMs: 100,
    maxMs: 400,
    discoveryMs: 1234,
    onDiscovery: (answer, bots) => discoveries.push({ ok: answer.ok, sigVersion: answer.sigVersion, ids: bots.map((b) => b.id) }),
    onChange: async (res) => { changedRes = res; },
    sleep: async (ms) => {
      slept.push(ms);
      tick++;
      if (tick === 1 || tick === 2) {
        // Idle steady-state: unchanged local bots (paused bot ignored) -> ZERO network calls
        assert.equal(srv.calls.length, doorCallsBefore);
        assert.equal(srv.whoami.calls.length, whoamiCallsBefore);
      } else if (tick === 3) {
        // User adds a brand-new local bot: delta -> ONE v2 add_bots request
        localBots = [
          ...localBots,
          { id: "bot-beta", name: "Beta", agent: "codex", paused: false },
        ];
      } else if (tick === 4) {
        // Reconciling outstanding add_bots (not approved yet on first poll)
      } else if (tick === 5) {
        // Admin approves bot-beta on mupot -> next reconciliation poll invokes onChange
        srv.whoami.grant(HOST_ID, {
          agent_id: AGENT_BETA,
          slug: "beta",
          name: "Beta",
          runtime: "codex",
          orca_bot_id: "bot-beta",
          handback: false,
        });
      }
    },
  });

  assert.deepEqual(slept, [1234, 1234, 1234, 100, 200], "5m discovery while idle, then grant poll backoff once add_bots is open");
  assert.equal(srv.calls.length - doorCallsBefore, 1, "one add_bots call on delta");
  assert.equal(srv.calls[0].body.sig_version, 2);
  assert.deepEqual(srv.calls[0].body.bots, [{ name: "Beta", agent_id: null, orca_bot_id: "bot-beta" }]);
  assert.deepEqual(discoveries, [{ ok: true, sigVersion: 2, ids: ["bot-beta"] }]);
  assert.ok(changedRes, "onChange restart callback invoked once newly approved bot reconciles");
  assert.deepEqual(changedRes.added.sort(), ["Alpha", "Beta"]);
  assert.equal(srv.whoami.calls.length - whoamiCallsBefore, 3, "one whoami when the new bot is seen, then the grant poll");
  assert.equal(logs.length, 1);
  assert.ok(!logs[0].includes(k.x), "public key is never logged");
  assert.ok(logs[0].includes(`${API}/computers/approve/creq_`));
});

test("continuous discovery: stopped or expired outstanding add_bots returns to idle 5m local polling; an expired one is then asked again", async () => {
  // Case A: admin stops the requested bot during reconciliation -> updates stopped snapshot, returns to idle 5m polling
  const k1 = freshKey();
  const cfg1 = makeConfig(k1.file);
  const srv1 = approvalServer({ tenant: TENANT, publicOrigin: API, registered: { [k1.x]: HOST_ID }, allowAddBots: true });
  srv1.whoami.grant(HOST_ID, { agent_id: AGENT_ALPHA, slug: "alpha", name: "Alpha", runtime: "claude", orca_bot_id: "bot-alpha" });
  let bots1 = [{ id: "bot-alpha", name: "Alpha", agent: "claude", paused: false }];
  const deps1 = { config: cfg1, host: "example-host", fetchImpl: srv1.fetchImpl, listBots: async () => ({ ok: true, bots: bots1 }), approvals: createApprovalCache() };
  const cur1 = await resolveGrantedSeats(deps1);

  const slept1 = [];
  const ac1 = new AbortController();
  let t1 = 0;
  let callsAfterStop = 0;
  await watchGrants({
    ...deps1,
    current: cur1,
    log: () => {},
    signal: ac1.signal,
    firstMs: 50,
    maxMs: 200,
    discoveryMs: 500,
    onChange: async () => { throw new Error("unexpected onChange"); },
    sleep: async (ms) => {
      slept1.push(ms);
      t1++;
      if (t1 === 1) bots1 = [...bots1, { id: "bot-beta", name: "Beta", agent: "codex", paused: false }];
      else if (t1 === 2) srv1.whoami.stop(HOST_ID, { agent_id: AGENT_BETA, stopped_at: "2026-12-20T00:00:00Z", orca_bot_id: "bot-beta" });
      else if (t1 === 3) {
        callsAfterStop = srv1.calls.length + srv1.whoami.calls.length;
        // Rename the stopped bot locally: must NOT trigger a new ask
        bots1 = bots1.map((b) => (b.id === "bot-beta" ? { ...b, name: "BetaRenamedAfterStop" } : b));
      } else if (t1 === 5) ac1.abort();
    },
  });
  assert.deepEqual(slept1, [500, 50, 500, 500, 500], "returns to 5m idle interval once stopped bot clears pending approval");
  // Ticks 3 and 4 are looks with the ended bot here: it may be allowed again on its page, so whoami, and nothing else.
  assert.equal(srv1.calls.length + srv1.whoami.calls.length, callsAfterStop + 2, "one whoami per look, no new request after stopped bot cleared and renamed");

  // Case B: outstanding add_bots request expires -> no network until the next idle tick, then asked again
  let clock = Date.now();
  const sec = () => Math.floor(clock / 1000);
  const k2 = freshKey();
  const cfg2 = makeConfig(k2.file);
  const srv2 = approvalServer({ tenant: TENANT, publicOrigin: API, registered: { [k2.x]: HOST_ID }, allowAddBots: true, clock: sec, expiresInSec: 60 });
  srv2.whoami.grant(HOST_ID, { agent_id: AGENT_ALPHA, slug: "alpha", name: "Alpha", runtime: "claude", orca_bot_id: "bot-alpha" });
  let bots2 = [{ id: "bot-alpha", name: "Alpha", agent: "claude", paused: false }];
  const deps2 = { config: cfg2, host: "example-host", fetchImpl: srv2.fetchImpl, listBots: async () => ({ ok: true, bots: bots2 }), approvals: createApprovalCache({ now: () => clock }) };
  const cur2 = await resolveGrantedSeats(deps2);

  const slept2 = [];
  const ac2 = new AbortController();
  let t2 = 0;
  let callsAfterExpire = 0;
  await watchGrants({
    ...deps2,
    current: cur2,
    log: () => {},
    signal: ac2.signal,
    now: () => clock,
    firstMs: 50,
    maxMs: 200,
    discoveryMs: 500,
    onChange: async () => { throw new Error("unexpected onChange"); },
    sleep: async (ms) => {
      slept2.push(ms);
      t2++;
      if (t2 === 1) bots2 = [...bots2, { id: "bot-beta", name: "Beta", agent: "codex", paused: false }];
      else if (t2 === 2) {
        clock += 120_000; // advance past 60s expiry
      } else if (t2 === 3) {
        callsAfterExpire = srv2.calls.length + srv2.whoami.calls.length;
        assert.equal(srv2.calls.length, 1, "nothing asked before the idle interval passed");
      } else if (t2 === 5) ac2.abort();
    },
  });
  assert.deepEqual(slept2, [500, 50, 500, 50, 100], "5m idle interval once approval expires, then the grant poll for the new request");
  assert.ok(callsAfterExpire > 0);
  assert.equal(srv2.calls.length, 2, "the expired request is made again, once");
});

test("zero-grant enrolled host: discovers newly created local bot alongside first-grant wait and reconciles onChange", async () => {
  const k = freshKey();
  const cfg = makeConfig(k.file);
  const srv = approvalServer({ tenant: TENANT, publicOrigin: API, registered: { [k.x]: HOST_ID }, allowAddBots: true });

  // Enrolled host with zero grants and initially zero local bots
  let localBots = [];
  const deps = { config: cfg, host: "example-host", fetchImpl: srv.fetchImpl, listBots: async () => ({ ok: true, bots: localBots }), approvals: createApprovalCache() };
  const current = await resolveGrantedSeats(deps);
  assert.equal(current.state, "approved");
  assert.deepEqual(current.granted, []);

  let changedRes = null;
  const discoveries = [];
  let tick = 0;
  await watchGrants({
    ...deps,
    current,
    log: () => {},
    firstMs: 50,
    maxMs: 200,
    discoveryMs: 500,
    onDiscovery: (answer, bots) => discoveries.push({ ok: answer.ok, sigVersion: answer.sigVersion, ids: bots.map((b) => b.id) }),
    onChange: async (res) => { changedRes = res; },
    sleep: async () => {
      tick++;
      if (tick === 1) {
        // User creates their first local bot on the already-enrolled zero-grant host
        localBots = [{ id: "bot-alpha", name: "Alpha", agent: "claude", paused: false }];
      } else if (tick === 2) {
        // Admin approves the newly discovered bot
        srv.whoami.grant(HOST_ID, {
          agent_id: AGENT_ALPHA,
          slug: "alpha",
          name: "Alpha",
          runtime: "claude",
          orca_bot_id: "bot-alpha",
          handback: false,
        });
      }
    },
  });

  assert.equal(srv.calls.length, 1, "opened add_bots v2 request for new local bot on zero-grant enrolled host");
  assert.equal(srv.calls[0].body.sig_version, 2);
  assert.deepEqual(srv.calls[0].body.bots, [{ name: "Alpha", agent_id: null, orca_bot_id: "bot-alpha" }]);
  assert.deepEqual(discoveries, [{ ok: true, sigVersion: 2, ids: ["bot-alpha"] }]);
  assert.ok(changedRes, "reconciled newly granted bot and invoked onChange");
  assert.deepEqual(changedRes.added, ["Alpha"]);
});

test("grant-reload: watchGrantReload sends v2 orca_bot_id bot specs and honors stopped[].orca_bot_id on local rename", async () => {
  const fileConfig = { fleets: [{ managed_by: MANAGED_BY, host: "example-host", seats: [] }] };
  const served = new Map();
  const bots = {
    ok: true,
    bots: [
      { id: "bot-stopped", name: "RenamedStoppedBot", agent: "claude", paused: false },
      { id: "bot-open", name: "OpenBot", agent: "codex", paused: false },
    ],
  };
  const filtered = unwokenBots({
    fileConfig,
    host: "example-host",
    bots,
    served,
    granted: [],
    stopped: [{ agent_id: AGENT_BETA, stopped_at: "2026-12-20T00:00:00Z", orca_bot_id: "bot-stopped" }],
  });
  assert.deepEqual(filtered.map((b) => b.id), ["bot-open"], "stopped bot excluded by orca_bot_id even after rename");

  const asked = [];
  const ac = new AbortController();
  let pass = 0;
  const service = { servedAgents: () => new Map(), reloadSeats: async () => ({ added: [], removed: [], skipped: [], restart: false }) };
  await watchGrantReload({
    fileConfig,
    host: "example-host",
    service,
    log: () => {},
    signal: ac.signal,
    sleep: async () => {},
    resolve: async () => {
      if (++pass === 2) ac.abort();
      return {
        state: "approved",
        hostAgentId: HOST_ID,
        granted: [],
        stopped: [{ agent_id: AGENT_BETA, stopped_at: "2026-12-20T00:00:00Z", orca_bot_id: "bot-stopped" }],
        bots,
      };
    },
    askDoor: async (specs) => {
      asked.push(specs);
      return { ok: true, url: `${API}/computers/approve/creq_0123456789abcdef0123456789abcdef`, code: "AAAA-BBBB" };
    },
  });
  assert.deepEqual(asked, [[{ name: "OpenBot", orca_bot_id: "bot-open" }]]);
});

test("doctor and init: include orca_bot_id in unmatched diagnostic output when present", async () => {
  const home = tmp();
  const dir = path.join(home, ".config/orca-seatlink");
  fs.mkdirSync(dir, { recursive: true });
  const kf = path.join(dir, "host-key.jwk");
  const x = createHostKey(kf);
  fs.writeFileSync(path.join(dir, "fleets.json"), JSON.stringify(makeConfig(kf)), { mode: 0o600 });

  const srv = approvalServer({ tenant: TENANT, publicOrigin: API, registered: { [x]: HOST_ID } });
  srv.whoami.grant(HOST_ID, { agent_id: AGENT_ALPHA, slug: "alpha", name: "Alpha", runtime: "claude", orca_bot_id: "bot-missing-99" });
  const run = async (cmd, args) => {
    if (args.at(-1) === "--help") return { ok: true, code: 0, stdout: "Usage: orca bot list [--json]", stderr: "" };
    if (args[0] === "bot" && args[1] === "list") return { ok: true, code: 0, stdout: JSON.stringify({ ok: true, result: { bots: [{ id: "bot-other", name: "Alpha", agent: "claude", paused: false }] } }), stderr: "" };
    if (cmd === "pgrep") return { ok: false, code: 1, stdout: "", stderr: "" };
    if (args.join(" ").startsWith("--user show -p LoadState")) return { ok: true, code: 0, stdout: "not-found\n", stderr: "" };
    return { ok: true, code: 0, stdout: "", stderr: "" };
  };
  const deps = {
    home,
    env: { HOME: home },
    siblingConfig: "/nonexistent/seatlink-test/fleets.json",
    platform: "linux",
    uid: process.getuid(),
    hostName: "example-host",
    orcaCli: "/usr/bin/orca",
    node: "/usr/bin/node",
    pluginDir: path.join(import.meta.dirname, ".."),
    stateDir: path.join(home, "state"),
    run,
    fetchImpl: srv.fetchImpl,
  };

  const doctorIo = makeTestIo();
  assert.equal(await cliMain(["doctor"], { io: doctorIo, ...deps }), 1);
  assert.match(doctorIo.text(), /no Orca bot here has id "bot-missing-99"/);

  const initIo = makeTestIo(["", "", "y"]);
  assert.equal(await cliMain(["init", "--no-service"], { io: initIo, ...deps }), 0);
  assert.match(initIo.text(), /no Orca bot here has id "bot-missing-99"/);
});

test("stopped-bot rename protection: renaming a stopped local bot (by orca_bot_id or config agent_id) never triggers add_bots", async () => {
  const k = freshKey();
  // Config has one seat mapped to AGENT_GAMMA (legacy stopped by agent_id without orca_bot_id on stopped entry)
  const cfg = makeConfig(k.file, [
    { seat: "gamma", harness: "claude", mupot_agent_id: AGENT_GAMMA, delivery_kind: "bot", bot_id: "bot-gamma-stopped", bot_name: "GammaOld", enabled: false },
  ]);

  // Unit check of discoverableBots directly
  const filtered = discoverableBots({
    config: cfg,
    host: "example-host",
    bots: {
      ok: true,
      bots: [
        { id: "bot-alpha", name: "Alpha", agent: "claude", paused: false },
        { id: "bot-beta-stopped", name: "CompletelyRenamedBeta", agent: "codex", paused: false },
        { id: "bot-gamma-stopped", name: "CompletelyRenamedGamma", agent: "claude", paused: false },
        { id: "bot-paused", name: "Paused", agent: "claude", paused: true },
        { id: "bot-fresh", name: "Fresh", agent: "codex", paused: false },
      ],
    },
    granted: [{ agent_id: AGENT_ALPHA, orca_bot_id: "bot-alpha" }],
    stopped: [
      { agent_id: AGENT_BETA, stopped_at: "2026-12-20T00:00:00Z", orca_bot_id: "bot-beta-stopped" },
      { agent_id: AGENT_GAMMA, stopped_at: "2026-12-20T00:00:00Z" },
    ],
  });
  assert.deepEqual(filtered.map((b) => b.id), ["bot-fresh"]);

  // End-to-end watchGrants: stopped bot renamed across polls triggers ZERO network calls
  const srv = approvalServer({ tenant: TENANT, publicOrigin: API, registered: { [k.x]: HOST_ID }, allowAddBots: true });
  srv.whoami.grant(HOST_ID, { agent_id: AGENT_ALPHA, slug: "alpha", name: "Alpha", runtime: "claude", orca_bot_id: "bot-alpha", handback: false });
  srv.whoami.stop(HOST_ID, { agent_id: AGENT_BETA, stopped_at: "2026-12-20T00:00:00Z", orca_bot_id: "bot-beta-stopped" });
  srv.whoami.stop(HOST_ID, { agent_id: AGENT_GAMMA, stopped_at: "2026-12-20T00:00:00Z" });

  let localBots = [
    { id: "bot-alpha", name: "Alpha", agent: "claude", paused: false },
    { id: "bot-beta-stopped", name: "BetaOriginal", agent: "codex", paused: false },
    { id: "bot-gamma-stopped", name: "GammaOriginal", agent: "claude", paused: false },
  ];
  const deps = { config: cfg, host: "example-host", fetchImpl: srv.fetchImpl, listBots: async () => ({ ok: true, bots: localBots }), approvals: createApprovalCache() };
  const current = await resolveGrantedSeats(deps);
  assert.equal(current.state, "approved");

  const callsAfterStart = srv.calls.length + srv.whoami.calls.length;
  const ac = new AbortController();
  let tick = 0;
  await watchGrants({
    ...deps,
    current,
    log: () => {},
    signal: ac.signal,
    discoveryMs: 10,
    sleep: async () => {
      tick++;
      if (tick === 1) {
        // Rename BOTH stopped local bots to brand-new names
        localBots = [
          { id: "bot-alpha", name: "Alpha", agent: "claude", paused: false },
          { id: "bot-beta-stopped", name: "BetaRenamedNewName", agent: "codex", paused: false },
          { id: "bot-gamma-stopped", name: "GammaRenamedNewName", agent: "claude", paused: false },
        ];
      } else if (tick === 3) {
        ac.abort();
      }
    },
  });
  assert.equal(srv.calls.length + srv.whoami.calls.length, callsAfterStart + 2, "two looks, one whoami each, no request after renaming stopped local bots");
});

test("continuous discovery: auto-falls back to v1 when server rejects v2 on add_bots", async () => {
  const k = freshKey();
  const cfg = makeConfig(k.file);
  const srv = approvalServer({ tenant: TENANT, publicOrigin: API, registered: { [k.x]: HOST_ID }, v1Only: true, allowAddBots: true });
  srv.whoami.grant(HOST_ID, { agent_id: AGENT_ALPHA, slug: "alpha", name: "Alpha", runtime: "claude", orca_bot_id: "bot-alpha" });

  let localBots = [{ id: "bot-alpha", name: "Alpha", agent: "claude", paused: false }];
  const deps = { config: cfg, host: "example-host", fetchImpl: srv.fetchImpl, listBots: async () => ({ ok: true, bots: localBots }), approvals: createApprovalCache() };
  const current = await resolveGrantedSeats(deps);

  const ac = new AbortController();
  let tick = 0;
  const seen = [];
  await watchGrants({
    ...deps,
    current,
    log: () => {},
    signal: ac.signal,
    discoveryMs: 10,
    onDiscovery: (ans) => seen.push(ans),
    sleep: async () => {
      tick++;
      if (tick === 1) localBots = [...localBots, { id: "bot-beta", name: "Beta", agent: "codex", paused: false }];
      else if (tick === 3) ac.abort();
    },
  });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].ok, true);
  assert.equal(seen[0].sigVersion, 1);
  assert.equal(srv.calls.length, 2, "v2 rejected by v1-only server, followed by v1 fallback");
  assert.equal(srv.calls[0].body.sig_version, 2);
  assert.equal("sig_version" in srv.calls[1].body, false);
});

// ── 5. Carried Slice-S1 P2s: restart recovery, bound conflict isolation, and >MAX_BOTS overflow ──

test("P2-a: watchGrants recovers and reconciles already-ungranted local bots across service restart (grant_reload off) while preserving zero-network idle steady state", async () => {
  // Case 1: Service restarts while bot-beta is already present locally with a pending approval link.
  const k = freshKey();
  const cfg = makeConfig(k.file);
  const srv = approvalServer({ tenant: TENANT, publicOrigin: API, registered: { [k.x]: HOST_ID }, allowAddBots: true });
  srv.whoami.grant(HOST_ID, { agent_id: AGENT_ALPHA, slug: "alpha", name: "Alpha", runtime: "claude", orca_bot_id: "bot-alpha" });

  // Both bot-alpha (already granted) and bot-beta (ungranted, pending approval before restart) exist at startup.
  const localBots = [
    { id: "bot-alpha", name: "Alpha", agent: "claude", paused: false },
    { id: "bot-beta", name: "Beta", agent: "codex", paused: false },
  ];
  const deps = { config: cfg, host: "example-host", fetchImpl: srv.fetchImpl, listBots: async () => ({ ok: true, bots: localBots }), approvals: createApprovalCache() };
  const current = await resolveGrantedSeats(deps);
  assert.equal(current.state, "approved");
  assert.deepEqual(current.added, ["Alpha"]);

  let changedRes = null;
  const slept = [];
  let tick = 0;
  await watchGrants({
    ...deps,
    current,
    log: () => {},
    firstMs: 50,
    maxMs: 200,
    discoveryMs: 500,
    onChange: async (res) => { changedRes = res; },
    sleep: async (ms) => {
      slept.push(ms);
      tick++;
      if (tick === 2) {
        // User approves the pre-existing link after restart -> must reconcile and trigger onChange!
        srv.whoami.grant(HOST_ID, { agent_id: AGENT_BETA, slug: "beta", name: "Beta", runtime: "codex", orca_bot_id: "bot-beta" });
      }
    },
  });

  assert.equal(srv.calls.length, 1, "startup immediately recovered/asked approval door for ungranted bot-beta");
  assert.deepEqual(srv.calls[0].body.bots, [{ name: "Beta", agent_id: null, orca_bot_id: "bot-beta" }]);
  assert.deepEqual(slept, [50, 100], "entered reconciliation polling without waiting 5m idle");
  assert.ok(changedRes, "approving existing link after restart reconciled and triggered onChange");
  assert.deepEqual(changedRes.added.sort(), ["Alpha", "Beta"]);

  // Case 2: Refusal (409 already_enrolled on older pot without add_bots) settles into zero-network idle steady state
  const k2 = freshKey();
  const cfg2 = makeConfig(k2.file);
  const srv2 = approvalServer({ tenant: TENANT, publicOrigin: API, registered: { [k2.x]: HOST_ID }, allowAddBots: false });
  srv2.whoami.grant(HOST_ID, { agent_id: AGENT_ALPHA, slug: "alpha", name: "Alpha", runtime: "claude", orca_bot_id: "bot-alpha" });
  const deps2 = { config: cfg2, host: "example-host", fetchImpl: srv2.fetchImpl, listBots: async () => ({ ok: true, bots: localBots }), approvals: createApprovalCache() };
  const cur2 = await resolveGrantedSeats(deps2);
  const ac2 = new AbortController();
  const slept2 = [];
  let callsAfterFirstSleep = 0;
  let t2 = 0;
  await watchGrants({
    ...deps2,
    current: cur2,
    log: () => {},
    signal: ac2.signal,
    firstMs: 50,
    maxMs: 200,
    discoveryMs: 500,
    onChange: async () => { throw new Error("unexpected onChange"); },
    sleep: async (ms) => {
      slept2.push(ms);
      t2++;
      if (t2 === 1) callsAfterFirstSleep = srv2.calls.length + srv2.whoami.calls.length;
      if (t2 === 3) ac2.abort();
    },
  });
  assert.deepEqual(slept2, [500, 500, 500], "after non-retryable refusal, stays on 5m idle timer");
  assert.equal(srv2.calls.length + srv2.whoami.calls.length, callsAfterFirstSleep + 2, "after the refusal: one whoami per look, no further request");
});

test("P2-b: bound orca_bot_id conflict never offers unrelated local bots in matchGrants or interactive seatlink init", async () => {
  const localBots = [
    { id: "bot-shared", name: "SharedBot", agent: "claude", paused: false },
    { id: "bot-unrelated-1", name: "UnrelatedOne", agent: "codex", paused: false },
    { id: "bot-unrelated-2", name: "UnrelatedTwo", agent: "claude", paused: false },
  ];
  const granted = [
    { agent_id: AGENT_ALPHA, slug: "alpha", name: "Alpha", runtime: "", orca_bot_id: "bot-shared" },
    { agent_id: AGENT_BETA, slug: "beta", name: "Beta", runtime: "", orca_bot_id: "bot-shared" },
  ];

  // Unit check: matchGrants returns explicit boundConflict with ONLY the conflicting bound bot in choices
  const m = matchGrants(granted, localBots);
  assert.deepEqual(m.matched, []);
  assert.equal(m.ambiguous.length, 2);
  for (const entry of m.ambiguous) {
    assert.equal(entry.boundConflict, "bot-shared");
    assert.deepEqual(entry.choices.map((b) => b.id), ["bot-shared"], "must NEVER include unrelated local bots");
  }

  // Interactive `seatlink init` check: reports conflict cleanly without prompting or offering unrelated local bots
  const home = tmp();
  const dir = path.join(home, ".config/orca-seatlink");
  fs.mkdirSync(dir, { recursive: true });
  const kf = path.join(dir, "host-key.jwk");
  const x = createHostKey(kf);
  const srv = approvalServer({ tenant: TENANT, publicOrigin: API, registered: { [x]: HOST_ID } });
  for (const g of granted) srv.whoami.grant(HOST_ID, g);

  const run = async (cmd, args) => {
    if (args.at(-1) === "--help") return { ok: true, code: 0, stdout: "Usage: orca bot list [--json]", stderr: "" };
    if (args[0] === "bot" && args[1] === "list") return { ok: true, code: 0, stdout: JSON.stringify({ ok: true, result: { bots: localBots } }), stderr: "" };
    if (cmd === "pgrep") return { ok: false, code: 1, stdout: "", stderr: "" };
    return { ok: true, code: 0, stdout: "", stderr: "" };
  };
  // Queue answers: api, tenant, confirm save ("y"). If init ever prompted for a bot choice, it would consume "y" and fail/misbehave.
  const io = makeTestIo([API, TENANT, "y"]);
  const code = await cliMain(["init", "--no-service"], {
    io,
    home,
    env: { HOME: home },
    siblingConfig: "/nonexistent/seatlink-test/fleets.json",
    platform: "linux",
    uid: process.getuid(),
    hostName: "example-host",
    orcaCli: "/usr/bin/orca",
    node: "/usr/bin/node",
    pluginDir: path.join(import.meta.dirname, ".."),
    stateDir: path.join(home, "state"),
    run,
    fetchImpl: srv.fetchImpl,
  });
  assert.equal(code, 0, io.text());
  assert.match(io.text(), /mupot bound more than one agent to Orca bot "SharedBot" \(id "bot-shared"\)/);
  assert.doesNotMatch(io.text(), /Which Orca bot is/, "bound conflict must never prompt interactively");
  assert.doesNotMatch(io.text(), /UnrelatedOne|UnrelatedTwo/, "unrelated local bots must never be offered");
  const savedCfg = JSON.parse(fs.readFileSync(path.join(dir, "fleets.json"), "utf8"));
  assert.deepEqual(savedCfg.fleets[0].seats, [], "conflicting bound agents are not silently mapped to unrelated bots");
});

test("P2-c: watchGrants discovery batch > MAX_BOTS (16) only advances seen baseline for sent bots so overflow bots are requested next", async () => {
  const k = freshKey();
  const cfg = makeConfig(k.file);
  const srv = approvalServer({ tenant: TENANT, publicOrigin: API, registered: { [k.x]: HOST_ID }, allowAddBots: true });
  srv.whoami.grant(HOST_ID, { agent_id: AGENT_ALPHA, slug: "alpha", name: "Alpha", runtime: "claude", orca_bot_id: "bot-alpha" });

  let localBots = [{ id: "bot-alpha", name: "Alpha", agent: "claude", paused: false }];
  const deps = { config: cfg, host: "example-host", fetchImpl: srv.fetchImpl, listBots: async () => ({ ok: true, bots: localBots }), approvals: createApprovalCache() };
  const current = await resolveGrantedSeats(deps);

  // Create 20 new local bots (exceeds MAX_BOTS = 16 -> 16 in batch 1, 4 overflow in batch 2)
  const twenty = Array.from({ length: 20 }, (_, i) => {
    const n = String(i + 1).padStart(2, "0");
    return { id: `bot-new-${n}`, name: `BotNew${n}`, agent: "codex", paused: false };
  });

  let clock = Date.now();
  const discoveries = [];
  let changedRes = null;
  let tick = 0;
  await watchGrants({
    ...deps,
    current,
    log: () => {},
    now: () => clock,
    firstMs: 50,
    maxMs: 200,
    discoveryMs: 500,
    onDiscovery: (ans, bots) => discoveries.push({ ok: ans.ok, ids: bots.map((b) => b.id) }),
    onChange: async (res) => { changedRes = res; },
    sleep: async () => {
      tick++;
      if (tick === 1) {
        // All 20 new bots appear at once
        localBots = [...localBots, ...twenty];
      } else if (tick === 2) {
        // Admin stops the first 16 bots so batch 1 clears; the 4 overflow bots must be requested next!
        for (let i = 0; i < 16; i++) {
          const n = String(i + 1).padStart(2, "0");
          srv.whoami.stop(HOST_ID, {
            agent_id: `bbbbbbbb-0000-4000-8000-0000000000${n}`,
            stopped_at: "2026-12-20T00:00:00Z",
            orca_bot_id: `bot-new-${n}`,
          });
        }
      } else if (tick === 3) {
        // Admin approves one of the 4 overflow bots -> must reconcile and trigger onChange!
        srv.whoami.grant(HOST_ID, {
          agent_id: AGENT_BETA,
          slug: "botnew17",
          name: "BotNew17",
          runtime: "codex",
          orca_bot_id: "bot-new-17",
        });
      }
    },
  });

  assert.equal(srv.calls.length, 2, "batch 1 sent 16 bots, batch 2 sent the 4 overflow bots");
  assert.equal(srv.calls[0].body.bots.length, 16);
  assert.deepEqual(
    srv.calls[1].body.bots.map((b) => b.orca_bot_id),
    ["bot-new-17", "bot-new-18", "bot-new-19", "bot-new-20"],
    "overflow bots were NOT silently skipped",
  );
  assert.equal(discoveries[0].ids.length, 16);
  assert.deepEqual(discoveries[1].ids, ["bot-new-17", "bot-new-18", "bot-new-19", "bot-new-20"]);
  assert.ok(changedRes, "approved overflow bot reconciled and triggered onChange");
  assert.ok(changedRes.added.includes("BotNew17"));
});

test("watchGrants includePending prioritization: keeps existing pending bots ahead of alphabetically-earlier overflow bots when capping to MAX_BOTS", async () => {
  const k = freshKey();
  const cfg = makeConfig(k.file);
  const srv = approvalServer({ tenant: TENANT, publicOrigin: API, registered: { [k.x]: HOST_ID }, allowAddBots: true });
  srv.whoami.grant(HOST_ID, { agent_id: AGENT_ALPHA, slug: "alpha", name: "Alpha", runtime: "claude", orca_bot_id: "bot-alpha" });

  // 10 Zeta bots arrive first -> become pendingApproval (10 < 16).
  const zetas = Array.from({ length: 10 }, (_, i) => {
    const n = String(i + 1).padStart(2, "0");
    return { id: `bot-zeta-${n}`, name: `Zeta${n}`, agent: "codex", paused: false };
  });
  // Then 10 alphabetically-earlier Aaa bots arrive while Zetas are still pending (total 20 > 16).
  const aaas = Array.from({ length: 10 }, (_, i) => {
    const n = String(i + 1).padStart(2, "0");
    return { id: `bot-aaa-${n}`, name: `Aaa${n}`, agent: "codex", paused: false };
  });

  let localBots = [{ id: "bot-alpha", name: "Alpha", agent: "claude", paused: false }];
  const deps = { config: cfg, host: "example-host", fetchImpl: srv.fetchImpl, listBots: async () => ({ ok: true, bots: localBots }), approvals: createApprovalCache() };
  const current = await resolveGrantedSeats(deps);

  const ac = new AbortController();
  let tick = 0;
  await watchGrants({
    ...deps,
    current,
    log: () => {},
    signal: ac.signal,
    firstMs: 50,
    maxMs: 200,
    discoveryMs: 500,
    onChange: async () => {},
    sleep: async () => {
      tick++;
      if (tick === 1) localBots = [...localBots, ...zetas];
      else if (tick === 2) localBots = [...localBots, ...aaas];
      else if (tick === 3) ac.abort();
    },
  });

  assert.equal(srv.calls.length, 2);
  assert.equal(srv.calls[0].body.bots.length, 10);
  const batch2Ids = srv.calls[1].body.bots.map((b) => b.orca_bot_id);
  assert.equal(batch2Ids.length, 16);
  for (const z of zetas) {
    assert.ok(batch2Ids.includes(z.id), `pending bot ${z.id} must stay prioritized ahead of alphabetically-earlier overflow`);
  }
  const aaaCount = batch2Ids.filter((id) => id.startsWith("bot-aaa-")).length;
  assert.equal(aaaCount, 6, "only the 6 remaining slots under MAX_BOTS are filled from overflow bots");
});
