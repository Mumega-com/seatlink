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
  assert.equal(handbackEnabled(v2.granted[2]), false, "non-boolean handback fails closed to false");
  assert.equal(parseGranted([{ agent_id: AGENT_ALPHA, handback: "true" }])[0].handback, undefined);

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

  // Two bound agents claiming the same orca_bot_id: fail closed (both ambiguous)
  const doubleBound = matchGrants(
    [
      { agent_id: AGENT_ALPHA, slug: "alpha", name: "Alpha", runtime: "", orca_bot_id: "bot-alpha" },
      { agent_id: AGENT_BETA, slug: "beta", name: "Beta", runtime: "", orca_bot_id: "bot-alpha" },
    ],
    localBots,
  );
  assert.deepEqual(doubleBound.matched, []);
  assert.deepEqual(doubleBound.ambiguous.map((x) => x.agent.agent_id).sort(), [AGENT_ALPHA, AGENT_BETA]);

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

// ── 4. lib/grant-watch.mjs: 5m continuous discovery, zero-network when unchanged, stopped-bot rename protection ──

test("continuous discovery: 5m default interval, zero network calls when unchanged, opens v2 add_bots only on delta", async () => {
  assert.equal(DISCOVERY_INTERVAL_MS, 5 * 60_000);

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
  const ac = new AbortController();
  let tick = 0;

  await watchGrants({
    ...deps,
    current,
    log: (l) => logs.push(l),
    signal: ac.signal,
    discoveryMs: 1234,
    onDiscovery: (answer, bots) => discoveries.push({ ok: answer.ok, sigVersion: answer.sigVersion, ids: bots.map((b) => b.id) }),
    sleep: async (ms) => {
      slept.push(ms);
      tick++;
      if (tick === 1 || tick === 2) {
        // Unchanged local bots (and paused bot stays paused): ZERO network calls
      } else if (tick === 3) {
        // User adds a brand-new local bot: delta -> ONE v2 add_bots request
        localBots = [
          ...localBots,
          { id: "bot-beta", name: "Beta", agent: "codex", paused: false },
        ];
      } else if (tick === 4 || tick === 5) {
        // Unchanged again (still bot-beta): ZERO additional network calls
      } else if (tick === 6) {
        // User unpauses bot-paused: delta -> ONE v2 add_bots request with both ungranted bots
        localBots = localBots.map((b) => (b.id === "bot-paused" ? { ...b, paused: false } : b));
      } else if (tick === 7) {
        ac.abort();
      }
    },
  });

  assert.ok(slept.every((ms) => ms === 1234), "discoveryMs interval is respected on every tick");
  assert.equal(srv.whoami.calls.length, whoamiCallsBefore, "zero extra whoami calls during unchanged/delta discovery");
  assert.equal(srv.calls.length - doorCallsBefore, 2, "exactly two add_bots calls (only on the two deltas)");
  assert.equal(srv.calls[0].body.sig_version, 2);
  assert.deepEqual(srv.calls[0].body.bots, [{ name: "Beta", agent_id: null, orca_bot_id: "bot-beta" }]);
  assert.equal(srv.calls[1].body.sig_version, 2);
  assert.deepEqual(srv.calls[1].body.bots, [
    { name: "Beta", agent_id: null, orca_bot_id: "bot-beta" },
    { name: "PausedBot", agent_id: null, orca_bot_id: "bot-paused" },
  ]);
  assert.deepEqual(discoveries, [
    { ok: true, sigVersion: 2, ids: ["bot-beta"] },
    { ok: true, sigVersion: 2, ids: ["bot-beta", "bot-paused"] },
  ]);
  assert.equal(logs.length, 2);
  for (const l of logs) {
    assert.ok(!l.includes(k.x), "public key is never logged");
    assert.ok(l.includes(`${API}/computers/approve/creq_`));
  }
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
  assert.equal(srv.calls.length + srv.whoami.calls.length, callsAfterStart, "zero network calls after renaming stopped local bots");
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
