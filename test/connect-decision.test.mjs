// `seatlink connect` ends on the person's decision, not on the full list of bots, and saves what was
// approved. Fake mupot, fake Orca, fake clock: no network, no real service.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { makeHealthWriter } from "../lib/health.mjs";
import { main as cliMain } from "../lib/setup/cli.mjs";
import { makeTestIo } from "../lib/setup/io.mjs";
import { createHostKey, publicKeyX } from "../lib/setup/hostkey.mjs";
import { MANAGED_BY } from "../lib/grant-seats.mjs";
import { createSeatlink } from "../lib/service.mjs";
import { discoverableBots, resolveGrantedSeats, watchGrants } from "../lib/grant-watch.mjs";
import { createApprovalCache } from "../lib/approval-link.mjs";
import { approvalServer } from "./fixtures/approval-server.mjs";

const API = "https://pot.example";
const TENANT = "example-tenant";
const HOST_ID = "11111111-2222-4333-8444-555555555555";
const AGENT_ALPHA = "aaaaaaaa-0000-4000-8000-000000000001";
const AGENT_BETA = "aaaaaaaa-0000-4000-8000-000000000002";
const MIN = 60_000;

const bot = (name) => ({ id: `bot-${name.toLowerCase()}`, name, agent: "claude", paused: false });
const grant = (name, id) => ({ agent_id: id, slug: name.toLowerCase(), name, runtime: "claude", orca_bot_id: `bot-${name.toLowerCase()}` });
const ALPHA = grant("Alpha", AGENT_ALPHA);
const BETA = grant("Beta", AGENT_BETA);

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "seatlink-decision-"));
const cfgFile = (home) => path.join(home, ".config/orca-seatlink/fleets.json");
const keyFile = (home) => path.join(home, ".config/orca-seatlink/host-key.jwk");

function fakeRun(bots, onStart = () => {}) {
  let installed = false;
  const calls = [];
  const ok = (stdout = "") => ({ ok: true, code: 0, stdout, stderr: "" });
  const run = async (cmd, args) => {
    calls.push([cmd, ...args].join(" "));
    if (args.at(-1) === "--help") return ok("Usage: orca bot list [--json]");
    if (args[0] === "bot") return ok(JSON.stringify({ ok: true, result: { bots } }));
    if (cmd === "pgrep") return { ok: false, code: 1, stdout: "", stderr: "" };
    if (cmd === "systemctl") {
      if (args.includes("enable") || args.includes("restart")) {
        installed = true;
        onStart();
      }
      if (args.includes("LoadState")) return ok(installed ? "loaded\n" : "not-found\n");
      if (args.includes("is-active")) return installed ? ok("active\n") : { ok: false, code: 3, stdout: "inactive\n", stderr: "" };
      if (args.includes("is-enabled")) return installed ? ok("enabled\n") : { ok: false, code: 1, stdout: "disabled\n", stderr: "" };
      if (args.includes("MainPID")) return ok("4242\n");
    }
    return ok(cmd === "loginctl" ? "yes\n" : "");
  };
  run.calls = calls;
  return run;
}

// A computer with `names` as its Orca bots. `enrolled`: the grants it already has (undefined: it is
// new). `answer(poll, person)` runs before each poll: the person's (or mupot's) doing.
function setup({ names = ["Alpha", "Scratch"], enrolled, answer = () => {}, interactive = false, args = [], seats, wrapFetch, service = "open", onStart, deps: over = {} } = {}) {
  const home = tmp();
  const srv = approvalServer({ tenant: TENANT, publicOrigin: API, allowAddBots: true });
  let x = null;
  const register = () => srv.register((x ??= publicKeyX(keyFile(home))), HOST_ID);
  if (enrolled) {
    fs.mkdirSync(path.dirname(keyFile(home)), { recursive: true });
    createHostKey(keyFile(home));
    register();
    for (const g of enrolled) srv.whoami.grant(HOST_ID, g);
  }
  if (seats) {
    fs.writeFileSync(cfgFile(home), JSON.stringify({
      config_version: 1, serve: "headless", serve_lock: true, mupot_api_url: API, mupot_tenant: TENANT,
      fleets: [{ name: "f", managed_by: MANAGED_BY, host: "example-host", host_agent_id: HOST_ID, host_key_file: keyFile(home), mode: "live", transport: "channel", auth_mode: "oauth-harness", seats }],
    }));
  }
  const person = { approveComputer: register, grant: (g) => srv.whoami.grant(HOST_ID, g), stop: (s) => srv.whoami.stop(HOST_ID, s) };
  const io = makeTestIo();
  io.interactive = interactive;
  const clock = { start: Date.now(), t: Date.now() };
  const state = { polls: 0 };
  // The service's own report, as it writes it once started: every seat of the file, in `service`.
  const report = (transport, more = {}) => {
    fs.mkdirSync(path.join(home, "state"), { recursive: true });
    const seats = (JSON.parse(fs.readFileSync(cfgFile(home), "utf8")).fleets ?? []).flatMap((f) => f.seats ?? []).map((s) => ({ seat: s.seat, transport }));
    fs.writeFileSync(path.join(home, "state", "service-status.json"), JSON.stringify({ version: "x", at: new Date(clock.t).toISOString(), seats, ...more }));
  };
  const run = fakeRun(names.map(bot), onStart ?? (() => service && report(service)));
  const go = () => cliMain(["connect", "--url", API, "--tenant", TENANT, "--no-open", ...args], {
    io, home, env: { HOME: home }, siblingConfig: "/nonexistent/seatlink-decision/fleets.json", platform: "linux", uid: process.getuid(),
    hostName: "example-host", orcaCli: "/usr/bin/orca", node: "/usr/bin/node", nodeVersion: "v22.14.0", pluginDir: path.join(import.meta.dirname, ".."),
    stateDir: path.join(home, "state"), run, fetchImpl: wrapFetch ? wrapFetch(srv.fetchImpl) : srv.fetchImpl, now: () => clock.t,
    sleep: async (ms) => { clock.t += ms; answer(++state.polls, person, (clock.t - clock.start) / MIN); },
    ...over,
  });
  const config = () => (fs.existsSync(cfgFile(home)) ? JSON.parse(fs.readFileSync(cfgFile(home), "utf8")) : null);
  const woken = () => config().fleets[0].seats.filter((s) => s.enabled !== false).map((s) => s.bot_name);
  return { home, io, run, go, config, woken, state, clock, srv, report, person };
}

const installed = (run) => run.calls.some((c) => c.includes("systemctl --user enable mupot-seatlink.service"));

test("a new computer with one bot that cannot be approved saves the approved one and installs the service", async () => {
  const s = setup({ answer: (n, p) => { if (n === 1) { p.approveComputer(); p.grant(ALPHA); } } });
  assert.equal(await s.go(), 0, s.io.text());
  assert.deepEqual(s.woken(), ["Alpha"]);
  assert.ok(installed(s.run));
  assert.ok(s.io.out.includes("  · Not approved: Scratch. When Scratch has an agent of the same name in mupot, run `seatlink connect` again; seatlink also asks for it again by itself."), s.io.text());
  assert.equal(s.state.polls, 2, "the answer, then one more look");
});

test("a decision that arrives in two answers is read whole", async () => {
  const s = setup({ names: ["Alpha", "Beta"], answer: (n, p) => {
    if (n === 1) p.approveComputer();
    if (n === 2) { p.grant(ALPHA); p.grant(BETA); }
  } });
  assert.equal(await s.go(), 0, s.io.text());
  assert.deepEqual(s.woken().sort(), ["Alpha", "Beta"]);
  assert.doesNotMatch(s.io.text(), /Not approved/);
});

test("--plugin, enrolled: waits for the list to grow, then saves the old and the new bot", async () => {
  const s = setup({ args: ["--plugin"], names: ["Alpha", "Beta", "Scratch"], enrolled: [ALPHA], answer: (n, p) => { if (n === 4) p.grant(BETA); } });
  assert.equal(await s.go(), 0, s.io.text());
  assert.deepEqual(s.woken().sort(), ["Alpha", "Beta"]);
  assert.equal(s.state.polls, 5);
  assert.match(s.io.text(), /Not approved: Scratch\./);
});

test("--plugin, enrolled: a grant that matches no bot here still ends the wait", async () => {
  const s = setup({ args: ["--plugin"], enrolled: [ALPHA], answer: (n, p) => { if (n === 1) p.grant({ agent_id: AGENT_BETA, slug: "elsewhere", name: "Elsewhere", runtime: "claude" }); } });
  assert.equal(await s.go(), 0, s.io.text());
  assert.equal(s.state.polls, 2);
  assert.deepEqual(s.woken(), ["Alpha"]);
});

test("--plugin, enrolled: a requested bot a person stopped ends the wait", async () => {
  const s = setup({ args: ["--plugin"], enrolled: [ALPHA], answer: (n, p) => { if (n === 2) p.stop({ agent_id: AGENT_BETA, stopped_at: "2026-01-01T00:00:00Z", orca_bot_id: "bot-scratch" }); } });
  assert.equal(await s.go(), 0, s.io.text());
  assert.equal(s.state.polls, 2);
  assert.deepEqual(s.woken(), ["Alpha"]);
  assert.doesNotMatch(s.io.text(), /Not approved/);
});

test("--plugin, enrolled, no answer: five minutes also in a terminal, saves what it may wake, says to run it again", async () => {
  const s = setup({ args: ["--plugin"], interactive: true, enrolled: [ALPHA] });
  assert.equal(await s.go(), 0, s.io.text());
  assert.deepEqual(s.woken(), ["Alpha"]);
  const minutes = (s.clock.t - s.clock.start) / MIN;
  assert.ok(minutes >= 5 && minutes < 6, `${minutes}`);
  assert.match(s.io.text(), /The request for Scratch is still open: https:\/\/pot\.example\/computers\/approve\/creq_[0-9a-f]{32} \(Code: [0-9A-Z]{4}-[0-9A-Z]{4}\)\./);
  assert.match(s.io.text(), /After you approve, run `seatlink connect --plugin` again\./);
  assert.doesNotMatch(s.io.text(), /Approved by mupot|Timed out|Still waiting/);
});

test("a computer that was never enrolled and gets no answer: an error with link and code, nothing saved", async () => {
  const s = setup();
  assert.equal(await s.go(), 1);
  assert.match(s.io.text(), /Timed out/);
  assert.match(s.io.text(), /computers\/approve\/creq_.*Code: /s);
  assert.equal(s.config(), null);
});

test("an older mupot that sends no grant list: no answer changes nothing", async () => {
  const s = setup({
    enrolled: [ALPHA],
    seats: [{ seat: "alpha", harness: "claude", mupot_agent_id: AGENT_ALPHA, delivery_kind: "bot", bot_id: "bot-alpha", bot_name: "Alpha", enabled: true }],
    wrapFetch: (f) => async (url, init) => {
      const res = await f(url, init);
      if (!String(url).endsWith("/whoami")) return res;
      const { granted, ...body } = await res.json();
      return new Response(JSON.stringify(body), { status: res.status, headers: { "content-type": "application/json" } });
    },
  });
  const before = s.config();
  assert.equal(await s.go(), 1, s.io.text());
  assert.deepEqual(s.config(), before);
});

test("in an interactive terminal connect waits past five minutes and says so at most once a minute", async () => {
  const s = setup({ interactive: true, answer: (n, p, minutes) => { if (minutes >= 20) { p.approveComputer(); p.grant(ALPHA); } } });
  assert.equal(await s.go(), 0, s.io.text());
  assert.deepEqual(s.woken(), ["Alpha"]);
  const still = s.io.out.filter((l) => /Still waiting/.test(l));
  assert.ok(still.length >= 15 && still.length <= 20, `${still.length} lines`);
  assert.ok(still.every((l) => !l.includes("\n")));
});

test("in an interactive terminal connect gives up after 30 minutes", async () => {
  const s = setup({ interactive: true });
  assert.equal(await s.go(), 1);
  const minutes = (s.clock.t - s.clock.start) / MIN;
  assert.ok(minutes >= 30 && minutes < 31, `${minutes}`);
});

test("not interactive, and --json in a terminal: five minutes, no waiting lines", async () => {
  for (const over of [{ interactive: false }, { interactive: true, args: ["--json"] }]) {
    const s = setup(over);
    assert.equal(await s.go(), 1);
    const minutes = (s.clock.t - s.clock.start) / MIN;
    assert.ok(minutes >= 5 && minutes < 6, `${minutes}`);
    assert.doesNotMatch(s.io.text(), /Still waiting/);
  }
});

test("a new computer approved with no bot: the config is written and the service can serve it", async () => {
  const s = setup({ answer: (n, p) => { if (n === 1) p.approveComputer(); } });
  assert.equal(await s.go(), 0, s.io.text());
  assert.deepEqual(s.woken(), []);
  assert.equal(s.config().fleets[0].host_agent_id, HOST_ID);
  assert.ok(installed(s.run));
  assert.match(s.io.text(), /Not approved: Alpha, Scratch\. Seatlink wakes no bot yet\. When they have agents of the same names in mupot, run `seatlink connect` again; seatlink also asks for them again by itself\./);
  assert.equal(s.io.out.at(-1), "Not done yet: no bot is woken. Run `seatlink doctor` to see what is missing.");
  const service = createSeatlink({ config: s.config(), orca: {}, log: () => {} });
  await service.start();
  await service.stop();
  assert.equal(service.seats.size, 0);
});

test("Ctrl-C while waiting writes nothing, on a new and on an enrolled computer", async () => {
  for (const [over, at] of [[{}, 2], [{ enrolled: [ALPHA], args: ["--plugin"] }, 2], [{ enrolled: [ALPHA], args: ["--plugin"], answer: (n, p) => { if (n === 1) p.grant(BETA); } }, 2]]) {
    const ac = new AbortController();
    const s = setup({ ...over, names: ["Alpha", "Beta", "Scratch"], answer: (n, p) => { over.answer?.(n, p); if (n === at) ac.abort(); }, deps: { signal: ac.signal } });
    assert.equal(await s.go(), 1, s.io.text());
    assert.equal(s.config(), null);
    assert.ok(!installed(s.run));
    assert.match(s.io.out.at(-1), /^Nothing was saved\. Paste the same line or run `seatlink connect( --plugin)?` to go on; the link stays good until \d{4}-\d\d-\d\d \d\d:\d\d UTC\.$/, s.io.text());
  }
});

test("an old config with a switched-off seat keeps it", async () => {
  const off = { seat: "scratch", harness: "claude", mupot_agent_id: "aaaaaaaa-0000-4000-8000-000000000009", delivery_kind: "bot", bot_id: "bot-scratch", bot_name: "Scratch", enabled: false };
  const s = setup({ names: ["Alpha", "Beta", "Scratch"], enrolled: [ALPHA, BETA], seats: [off] });
  assert.equal(await s.go(), 0, s.io.text());
  assert.deepEqual(s.config().fleets[0].seats.find((x) => x.enabled === false), off);
  assert.deepEqual(s.woken().sort(), ["Alpha", "Beta"]);
  assert.doesNotMatch(s.io.text(), /Not approved|Approve /);
});

test("--json names the bots that were not approved and keeps its shape", async () => {
  const s = setup({ args: ["--json"], answer: (n, p) => { if (n === 1) { p.approveComputer(); p.grant(ALPHA); } } });
  assert.equal(await s.go(), 0, s.io.text());
  const out = JSON.parse(s.io.text());
  assert.equal(out.phase, "ready");
  assert.equal(out.approval.status, "approved");
  assert.deepEqual(out.not_approved, ["Scratch"]);
  assert.deepEqual(out.bots.map((b) => b.name), ["Alpha"]);
});

test("--plugin says to run connect again, since nothing asks by itself there", async () => {
  const s = setup({ args: ["--plugin"], answer: (n, p) => { if (n === 1) { p.approveComputer(); p.grant(ALPHA); } } });
  assert.equal(await s.go(), 0, s.io.text());
  assert.match(s.io.text(), /Not approved: Scratch\. When Scratch has an agent of the same name in mupot, run `seatlink connect --plugin` again\./);
  assert.doesNotMatch(s.io.text(), /by itself/);
});

test("an approved computer does not wait: it saves, installs and shows link, code and what to approve", async () => {
  const s = setup({ names: ["Alpha", "Beta"], enrolled: [ALPHA], interactive: true });
  assert.equal(await s.go(), 0, s.io.text());
  assert.equal(s.state.polls, 0);
  assert.deepEqual(s.woken(), ["Alpha"]);
  assert.ok(installed(s.run));
  const out = s.io.out;
  const i = out.indexOf("  Approve the new bots here (each needs an agent of the same name in mupot). From then on Seatlink wakes them; you do not have to run this again.");
  assert.ok(i > out.findIndex((l) => /Saved /.test(l)), s.io.text());
  assert.match(out[i - 1], /^  https:\/\/pot\.example\/computers\/approve\/creq_[0-9a-f]{32}$/);
  assert.match(out[i - 2], /^  Code: [0-9A-Z]{4}-[0-9A-Z]{4}$/);
});

test("an approved computer with --json does not wait and names what is not approved yet", async () => {
  const s = setup({ enrolled: [ALPHA], args: ["--json"] });
  assert.equal(await s.go(), 0, s.io.text());
  const out = JSON.parse(s.io.text());
  assert.equal(s.state.polls, 0);
  assert.equal(out.approval.status, "pending");
  assert.match(out.approval.url, /computers\/approve\/creq_/);
  assert.deepEqual(out.not_approved, ["Scratch"]);
});

// What the installed service does next, with the config connect wrote and the same mupot.
for (const [title, enrolled] of [["one bot", [ALPHA]], ["no bot", []]]) {
  test(`the running service picks up an approval given after connect ended (${title} approved before)`, async () => {
    const s = setup({ names: ["Alpha", "Beta"], enrolled });
    const requests = [];
    const fetchImpl = async (url, init) => {
      const res = await s.srv.fetchImpl(url, init);
      if (String(url).endsWith("/approval-request")) requests.push(await res.clone().json());
      return res;
    };
    assert.equal(await s.go(), 0, s.io.text());
    const config = s.config();
    const deps = { config, host: "example-host", fetchImpl: s.srv.fetchImpl, listBots: async () => ({ ok: true, bots: ["Alpha", "Beta"].map(bot) }), approvals: createApprovalCache() };
    // connect asked once through the server's own door; ask again as the service does and compare.
    const first = s.srv.calls.length;
    const current = await resolveGrantedSeats(deps);
    const ac = new AbortController();
    let sleeps = 0;
    const logs = [];
    let changed = null;
    await watchGrants({
      ...deps, fetchImpl, current, signal: ac.signal, log: (l) => logs.push(l), onChange: async (res) => { changed = res; },
      sleep: async () => { if (++sleeps === 2) s.srv.whoami.grant(HOST_ID, BETA); if (sleeps > 10) ac.abort(); },
    });
    assert.ok(changed?.added.includes("Beta"), logs.join("\n"));
    assert.equal(first, 1);
    const url = s.io.text().match(/https:\/\/pot\.example\/computers\/approve\/creq_[0-9a-f]{32}/)[0];
    // The service asks too, at its start, and gets the same open request back.
    assert.equal(requests.length, 1);
    for (const r of requests) assert.deepEqual([r.url, r.created], [url, false]);
  });
}

test("a seat switched off in a hand-made fleet does not hold its bot back", async () => {
  const s = setup({ names: ["Alpha", "Beta", "Scratch"], enrolled: [ALPHA] });
  fs.writeFileSync(cfgFile(s.home), JSON.stringify({
    config_version: 1, serve: "headless", serve_lock: true, mupot_api_url: API, mupot_tenant: TENANT,
    fleets: [{ name: "hand", host: "example-host", seats: [{ seat: "s", mupot_agent_id: "aaaaaaaa-0000-4000-8000-000000000009", bot_id: "bot-scratch", enabled: false }] }],
  }));
  assert.equal(await s.go(), 0, s.io.text());
  assert.deepEqual(s.srv.calls.map((c) => c.body.bots.map((b) => b.name)), [["Beta", "Scratch"]]);
  assert.deepEqual(
    discoverableBots({ config: s.config(), host: "example-host", bots: { ok: true, bots: ["Alpha", "Beta", "Scratch"].map(bot) }, granted: [ALPHA] }).map((b) => b.name),
    ["Beta", "Scratch"],
  );
});

// The request for new bots fails for one reason or another. `status` is what mupot answers it with.
const refusing = (status, body) => (f) => async (url, init) =>
  String(url).endsWith("/approval-request") ? new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }) : f(url, init);

test("an approved computer saves what it may wake when the request for new bots fails, and says it could not ask", async () => {
  for (const [status, body, enrolled] of [[503, { error: "x" }, [ALPHA]], [404, { error: "not_available" }, [ALPHA]], [429, { error: "busy" }, []], [409, { error: "already_enrolled" }, []]]) {
    const s = setup({ names: ["Alpha", "Beta"], enrolled, wrapFetch: refusing(status, body) });
    assert.equal(await s.go(), 0, s.io.text());
    assert.deepEqual(s.woken(), enrolled.map((g) => g.name), `${status}`);
    assert.ok(installed(s.run));
    assert.match(s.io.text(), /could not ask|does not accept add-bot/i);
    assert.doesNotMatch(s.io.text(), /Approve the new bots/);
  }
});

test("a computer that is not approved still fails when the request fails", async () => {
  const s = setup({ wrapFetch: refusing(503, { error: "x" }) });
  assert.equal(await s.go(), 1);
  assert.equal(s.config(), null);
});

test("the first request of a new computer leaves out a bot switched off in the managed fleet, not one off in a hand-made fleet", async () => {
  const off = (fleet) => [{ seat: "s", mupot_agent_id: "aaaaaaaa-0000-4000-8000-000000000009", bot_id: "bot-scratch", bot_name: "Scratch", enabled: false }];
  for (const managed of [true, false]) {
    const s = setup({ names: ["Alpha", "Scratch"] });
    fs.mkdirSync(path.dirname(cfgFile(s.home)), { recursive: true });
    fs.writeFileSync(cfgFile(s.home), JSON.stringify({ config_version: 1, serve: "headless", serve_lock: true, mupot_api_url: API, mupot_tenant: TENANT, fleets: [{ name: "f", host: "example-host", ...(managed ? { managed_by: MANAGED_BY } : {}), seats: off() }] }));
    assert.equal(await s.go(), 1);
    assert.deepEqual(s.srv.calls[0].body.bots.map((b) => b.name), managed ? ["Alpha"] : ["Alpha", "Scratch"], `managed ${managed}`);
  }
});

test("the service's first request leaves a switched-off bot out too", async () => {
  const s = setup({ names: ["Alpha", "Scratch"] });
  createHostKeyFor(s);
  const config = { mupot_api_url: API, mupot_tenant: TENANT, fleets: [
    { name: "f", managed_by: MANAGED_BY, host: "example-host", host_key_file: keyFile(s.home), seats: [{ seat: "s", bot_id: "bot-scratch", enabled: false }] },
  ] };
  await resolveGrantedSeats({ config, host: "example-host", fetchImpl: s.srv.fetchImpl, listBots: async () => ({ ok: true, bots: ["Alpha", "Scratch"].map(bot) }) });
  assert.deepEqual(s.srv.calls[0].body.bots.map((b) => b.name), ["Alpha"]);
});

function createHostKeyFor(s) {
  fs.mkdirSync(path.dirname(keyFile(s.home)), { recursive: true });
  createHostKey(keyFile(s.home));
}

// ── the last thing a person sees ─────────────────────────────────────────────────────────────

// The wake channel's ticket, which the approval fake does not serve.
const withTickets = (fetchImpl) => async (url, init) => (String(url).endsWith("/api/fleet/events/ticket")
  ? new Response(JSON.stringify({ ticket: "t", agents: JSON.parse(init.body).agents, refused: [] }), { status: 200, headers: { "content-type": "application/json" } })
  : fetchImpl(url, init));

const approveBoth = (n, p) => { if (n === 1) { p.approveComputer(); p.grant(ALPHA); p.grant(BETA); } };

test("connect ends with one plain line per bot and then what to do now", async () => {
  const s = setup({ names: ["Alpha", "Beta"], answer: approveBoth, wrapFetch: withTickets });
  assert.equal(await s.go(), 0, s.io.text());
  assert.deepEqual(s.io.out.slice(-5), [
    "",
    "  ✓ Alpha: ready, mail wakes it from now on",
    "  ✓ Beta: ready, mail wakes it from now on",
    "",
    "Done. The page you approved shows whether Alpha and Beta wake.",
  ], s.io.text());
  assert.equal(s.io.out.filter((l) => /^ *Code: /.test(l)).length, 1, "the code once");
  assert.doesNotMatch(s.io.text(), /legacy name match|ticket ok|stream |handback|<company>/i);
  const log = fs.readFileSync(path.join(s.home, "state", "seatlink.log"), "utf8");
  assert.match(log, /connect: Alpha: orca_bot_id bot-alpha, ticket ok, stream open, handback off/);
});

test("--verbose shows how each bot was matched and reached", async () => {
  const s = setup({ names: ["Alpha"], args: ["--verbose"], wrapFetch: withTickets, answer: (n, p) => { if (n === 1) { p.approveComputer(); p.grant(ALPHA); } } });
  assert.equal(await s.go(), 0, s.io.text());
  assert.match(s.io.text(), /Alpha: orca_bot_id bot-alpha, ticket ok, stream open/);
  assert.equal(s.io.out.at(-1), "Done. The page you approved shows whether Alpha wakes.");
});

test("a computer approved before is told where to see it", async () => {
  const s = setup({ names: ["Alpha"], enrolled: [ALPHA], wrapFetch: withTickets });
  assert.equal(await s.go(), 0, s.io.text());
  assert.equal(s.io.out.at(-1), "Done. To see it: open Alpha in mupot and press Test wake.");
  assert.doesNotMatch(s.io.text(), /Code: /);
});

test("Ctrl-C from the terminal says nothing was saved and until when the link is good", async () => {
  const before = process.listenerCount("SIGINT");
  const s = setup({ answer: (n) => { if (n === 1) process.emit("SIGINT"); } });
  assert.equal(await s.go(), 1, s.io.text());
  assert.equal(s.config(), null);
  assert.match(s.io.out.at(-1), /^Nothing was saved\. .* the link stays good until /);
  assert.equal(process.listenerCount("SIGINT"), before, "the handler is gone after the wait");
});

test("connect uses the config your service reads, when two config files lie there", async () => {
  const s = setup({ names: ["Alpha"], enrolled: [ALPHA], wrapFetch: withTickets });
  const mine = path.join(s.home, "mine.json");
  const own = (note) => JSON.stringify({ config_version: 1, serve: "headless", serve_lock: true, mupot_api_url: API, mupot_tenant: TENANT, fleets: [], note });
  fs.writeFileSync(mine, own("mine"));
  fs.mkdirSync(path.dirname(cfgFile(s.home)), { recursive: true });
  fs.writeFileSync(cfgFile(s.home), own("usual"));
  const unit = path.join(s.home, ".config/systemd/user/mupot-seatlink.service");
  fs.mkdirSync(path.dirname(unit), { recursive: true });
  fs.writeFileSync(unit, `# seatlink-managed-by: seatlink service install\n[Service]\nEnvironment="ORCA_SEATLINK_CONFIG=${mine}"\n`);
  s.run.loaded?.();
  const code = await s.go();
  assert.equal(code, 0, s.io.text());
  assert.equal(JSON.parse(fs.readFileSync(cfgFile(s.home), "utf8")).fleets.length, 0, "the usual file is not touched");
  assert.equal(JSON.parse(fs.readFileSync(mine, "utf8")).fleets[0].seats[0].bot_name, "Alpha");
  assert.ok(fs.readFileSync(unit, "utf8").includes(`ORCA_SEATLINK_CONFIG=${mine}`));
});

test("--json says why the request for new bots failed, and stays ok for what is saved", async () => {
  const s = setup({ names: ["Alpha", "Beta"], enrolled: [ALPHA], args: ["--json"], wrapFetch: refusing(429, { error: "busy" }) });
  assert.equal(await s.go(), 0, s.io.text());
  const out = JSON.parse(s.io.text());
  assert.equal(out.ok, true);
  assert.deepEqual(out.approval, { status: "failed", reason: "busy" });
  assert.deepEqual(out.not_approved, ["Beta"]);
});

test("in the terminal the failed request says what to do", async () => {
  const s = setup({ names: ["Alpha", "Beta"], enrolled: [ALPHA], wrapFetch: refusing(429, { error: "busy" }) });
  assert.equal(await s.go(), 0, s.io.text());
  assert.match(s.io.text(), /Could not ask mupot to approve: Beta\. mupot is busy, .*in a few minutes\./);
});

// ── each line says what is so ────────────────────────────────────────────────────────────────

const approveAlpha = (n, p) => { if (n === 1) { p.approveComputer(); p.grant(ALPHA); } };
const ALPHA_SEAT = { seat: "alpha", harness: "claude", mupot_agent_id: AGENT_ALPHA, delivery_kind: "bot", bot_id: "bot-alpha", bot_name: "Alpha", enabled: true };
const rewrite = (s, change) => {
  const c = s.config();
  change(c);
  fs.writeFileSync(cfgFile(s.home), JSON.stringify(c));
};
const ticket = (answer) => (f) => async (url, init) => (String(url).endsWith("/api/fleet/events/ticket") ? answer(init) : f(url, init));
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const notDone = "Not done yet: no bot is woken. Run `seatlink doctor` to see what is missing.";

const notReady = [
  ["the bot is paused", { paused: true }, "Alpha: not ready, it is paused in Orca. Unpause it there."],
  ["mupot refuses one bot", { wrapFetch: ticket((i) => json(200, { ticket: "t", agents: [], refused: JSON.parse(i.body).agents.map((agent) => ({ agent, reason: "not_granted" })) })) }, "Alpha: not ready, mupot does not let this computer wake it. `seatlink doctor` says why and what to do."],
  ["mupot refuses them all", { wrapFetch: ticket(() => json(403, { error: "forbidden" })) }, "Alpha: not ready, mupot does not let this computer wake it. `seatlink doctor` says why and what to do."],
  ["mupot does not answer", { wrapFetch: ticket(() => { throw new Error("offline"); }) }, "Alpha: approved, but mupot could not be asked just now. Run `seatlink doctor` in a minute."],
  ["the service does not run", { stopped: true }, "Alpha: not ready, the background service is not running. Run `seatlink doctor`."],
  ["its fleet only watches", { watch: true }, "Alpha: watched only (mode in fleets.json), mail does not wake it"],
];
for (const [state, how, line] of notReady) {
  test(`connect does not say ready when ${state}`, async () => {
    const run = fakeRun([{ ...bot("Alpha"), paused: how.paused === true }]);
    const stopped = async (cmd, args) => (how.stopped && args.includes("is-active") ? { ok: false, code: 3, stdout: "inactive\n", stderr: "" } : run(cmd, args));
    const s = setup({ names: ["Alpha"], enrolled: [ALPHA], seats: [ALPHA_SEAT], wrapFetch: how.wrapFetch ?? withTickets, deps: { run: stopped } });
    if (how.watch) rewrite(s, (c) => { c.fleets[0].mode = "shadow"; });
    assert.equal(await s.go(), 0, s.io.text());
    assert.ok(s.io.out.includes(`  · ${line}`), s.io.text());
    assert.doesNotMatch(s.io.text(), /Alpha: ready/);
    assert.equal(s.io.out.at(-1), notDone);
  });
}

const HAND = { name: "hand", host: "example-host", mode: "live", seats: [{ seat: "mine", harness: "claude", mupot_agent_id: "aaaaaaaa-0000-4000-8000-000000000009", bot_id: "bot-alpha", enabled: true }] };
for (const mode of ["live", "shadow"]) {
  test(`with your own fleet (${mode}), connect says what is woken`, async () => {
    const s = setup({ names: ["Alpha"], answer: (n, p) => { if (n === 1) p.approveComputer(); }, wrapFetch: withTickets });
    fs.mkdirSync(path.dirname(cfgFile(s.home)), { recursive: true });
    fs.writeFileSync(cfgFile(s.home), JSON.stringify({ config_version: 1, serve: "headless", serve_lock: true, mupot_api_url: API, mupot_tenant: TENANT, fleets: [{ ...HAND, mode }] }));
    await s.go();
    if (mode === "live") {
      assert.doesNotMatch(s.io.text(), /no bot is woken|No bot is set up|wakes no bot/i);
      assert.equal(s.io.out.at(-1), "Done. Seatlink goes on waking the bots of your own fleet in fleets.json.");
    } else assert.doesNotMatch(s.io.text(), /goes on waking/);
  });
}

for (const opens of [true, false]) {
  test(`connect --verify waits for the stream, ${opens ? "until it is open" : "half a minute at most"}`, async () => {
    let waited = 0;
    let s;
    s = setup({ names: ["Alpha"], enrolled: [ALPHA], seats: [ALPHA_SEAT], wrapFetch: withTickets, args: ["--verify"], service: null, deps: {
      sleep: async (ms) => {
        s.clock.t += ms;
        waited += ms;
        if (opens && waited >= 5_000) {
          fs.mkdirSync(path.join(s.home, "state"), { recursive: true });
          fs.writeFileSync(path.join(s.home, "state", "service-status.json"), JSON.stringify({ version: "x", at: new Date(s.clock.t).toISOString(), seats: [{ seat: "alpha", transport: "open" }] }));
        }
      },
    } });
    assert.equal(await s.go(), opens ? 0 : 1, s.io.text());
    assert.match(s.io.text(), opens ? /Wake channel ready/ : /Wake check failed: .*not reported open/);
    assert.ok(opens ? waited < 10_000 : waited >= 29_000 && waited <= 31_000, `waited ${waited}`);
  });
}

test("after the link has run out, Ctrl-C does not say it stays good", async () => {
  let s;
  s = setup({ answer: (n) => { if (n === 1) { s.clock.t += 25 * 60 * MIN; process.emit("SIGINT"); } }, interactive: true });
  assert.equal(await s.go(), 1, s.io.text());
  assert.match(s.io.out.at(-1), /^Nothing was saved\. /);
  assert.doesNotMatch(s.io.text(), /stays good/);
});

test("with grant_reload, connect does not promise that seatlink asks again for a bot left out", async () => {
  const s = setup({ answer: approveAlpha, wrapFetch: withTickets });
  fs.mkdirSync(path.dirname(cfgFile(s.home)), { recursive: true });
  fs.writeFileSync(cfgFile(s.home), JSON.stringify({ config_version: 1, serve: "headless", serve_lock: true, grant_reload: true, mupot_api_url: API, mupot_tenant: TENANT, fleets: [] }));
  assert.equal(await s.go(), 0, s.io.text());
  assert.match(s.io.text(), /Not approved: Scratch/);
  assert.doesNotMatch(s.io.text(), /asks for it again by itself/);
});

for (const flag of ["--json", "--verify"]) {
  test(`connect ${flag} does not say ready about a fleet that only watches`, async () => {
    const s = setup({ names: ["Alpha"], enrolled: [ALPHA], seats: [ALPHA_SEAT], wrapFetch: withTickets, args: [flag] });
    rewrite(s, (c) => { c.fleets[0].mode = "shadow"; });
    const code = await s.go();
    assert.doesNotMatch(s.io.text(), /ready_untested|Wake channel ready|Alpha: ready/);
    if (flag === "--json") assert.match(s.io.text(), /"wake_status": ?"watched_only"/);
    else {
      assert.equal(code, 1, s.io.text());
      assert.match(s.io.text(), /Wake check failed: .*only watch/);
    }
  });
}

test("connect says where it kept your old service file, and --json names it", async () => {
  for (const args of [[], ["--json"]]) {
    const s = setup({ names: ["Alpha"], enrolled: [ALPHA], seats: [ALPHA_SEAT], wrapFetch: withTickets, args });
    const unit = path.join(s.home, ".config/systemd/user/mupot-seatlink.service");
    fs.mkdirSync(path.dirname(unit), { recursive: true });
    fs.writeFileSync(unit, "# seatlink-managed-by: seatlink service install\n[Service]\nNice=5\n");
    s.run.loaded?.();
    await s.go();
    const copy = `${unit}.before-`;
    assert.ok(s.io.text().includes(copy), s.io.text());
    if (args.length) assert.doesNotThrow(() => JSON.parse(s.io.out.join("\n")), "the note does not break the JSON");
  }
});

test("without orca, connect says to run it in a terminal inside Orca", async () => {
  const s = setup({ deps: { run: async () => ({ ok: false, code: "ENOENT", stdout: "", stderr: "" }) } });
  assert.equal(await s.go(), 1, s.io.text());
  assert.match(s.io.text(), /`orca` command was not found.*\n.*in a terminal inside Orca/);
});

// ---- "ready" only when the service's own report says the stream is open ----

const STARTS = "Alpha: approved; it starts in a moment. `seatlink doctor` shows when it is ready.";
const FAILED = (state) => `Alpha: not ready, the stream to mupot failed (${state}). \`seatlink doctor\` says why and what to do.`;
for (const [what, service, opensAt, line, ready] of [
  ["open", "open", null, "Alpha: ready, mail wakes it from now on", true],
  ["starting, then open", "connecting", 3_000, "Alpha: ready, mail wakes it from now on", true],
  ["starting for ever", "connecting", null, STARTS, false],
  ["closed and trying again", "closed", null, STARTS, false],
  ["a weld failure", "weld:http_500", null, FAILED("weld:http_500"), false],
  ["refused", "refused:not_granted", null, FAILED("refused:not_granted"), false],
  ["taken away", "removed", null, FAILED("removed"), false],
]) {
  for (const json of [false, true]) {
    test(`connect${json ? " --json" : ""}, the stream is ${what}`, async () => {
      let waited = 0;
      let s;
      s = setup({ names: ["Alpha"], enrolled: [ALPHA], seats: [ALPHA_SEAT], wrapFetch: withTickets, service, args: json ? ["--json"] : [], deps: {
        sleep: async (ms) => {
          s.clock.t += ms;
          waited += ms;
          if (opensAt && waited >= opensAt) s.report("open");
        },
      } });
      assert.equal(await s.go(), 0, s.io.text());
      if (json) assert.equal(JSON.parse(s.io.out.at(-1)).bots[0].ready, ready, s.io.text());
      else assert.ok(s.io.out.includes(`  ${ready ? "✓" : "·"} ${line}`), s.io.text());
      if (!json) assert.equal(s.io.out.some((l) => l.startsWith("Almost done.")), line === STARTS, s.io.text());
      if (line === STARTS) assert.ok(waited >= 9_000 && waited <= 10_000, `waited ${waited}`);
      else assert.equal(waited, opensAt ?? 0);
    });
  }
}

test("connect does not take the report of the service from before for this one", async () => {
  let s;
  s = setup({ names: ["Alpha"], enrolled: [ALPHA], seats: [ALPHA_SEAT], wrapFetch: withTickets, service: null });
  s.report("open", { pid: 17 });
  assert.equal(await s.go(), 0, s.io.text());
  assert.ok(s.io.out.includes(`  · ${STARTS}`), s.io.text());
});

// The real run-headless.mjs with only its imports replaced, as the service manager would start it:
// its timers run on the test's clock, and its stream opens `opensAfter` ms after the start.
function startedRunner({ clock, home, opensAfter }) {
  const timers = [];
  const seats = new Map();
  const startedAt = clock.t;
  const setTimer = (fn, every) => {
    const timer = { fn, every, next: clock.t + every, cleared: false, unrefed: false, unref() { timer.unrefed = true; } };
    timers.push(timer);
    return timer;
  };
  const config = JSON.parse(fs.readFileSync(cfgFile(home), "utf8"));
  for (const spec of config.fleets.flatMap((f) => f.seats)) seats.set(spec.seat, { agent: spec.mupot_agent_id, transport: "connecting" });
  const service = { seats, start: async () => {}, stop: async () => {}, status: () => [...seats].map(([seat, s]) => ({ seat, transport: s.transport })) };
  const written = [];
  const file = path.join(home, "state", "service-status.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const source = fs.readFileSync(new URL("../run-headless.mjs", import.meta.url), "utf8").replace(/^import .*;\n/gm, "");
  vm.runInNewContext(source, {
    makeHealthWriter: (opts) => makeHealthWriter({ ...opts, file, now: () => clock.t, pid: 4242, write: (f, data) => { written.push(clock.t - startedAt); fs.writeFileSync(f, JSON.stringify(data)); } }),
    currentVersion: () => "test", thisHost: () => "example-host", hasManagedFleet: () => false, grantReloadEnabled: () => false,
    loadConfig: () => config, createSeatlink: () => service, herdrServedUuids: () => [], createApprovalCache: () => ({}),
    makeOrcaGate: () => ({ orca: async () => null, problem: () => null }), resolveOrcaCli: () => "orca", makeOrca: () => ({}), makeRegistry: () => ({ lookup: () => null }),
    resolveHerdrSeatsFile: () => null, resolveNotifyScript: () => null, makeAlerter: () => ({}), makeOperatorNotifier: () => async () => ({ ok: true }),
    probeSeats() {}, makeStatusReporter: () => ({}), clampStatusInterval: () => 0, makeOrcaMailBridge: () => ({ pass: async () => {} }),
    makeServeLock: () => ({ release() {}, verify: () => true }), guardServe: () => ({ stop() {} }), serveLockEnabled: () => false,
    LOG_FILE: "unused", appendLine() {}, console: { log() {} }, process: { on() {}, once() {}, exit() {} }, os, path,
    setInterval: setTimer, clearInterval: (timer) => (timer.cleared = true),
  });
  const advance = (ms) => {
    for (const end = clock.t + ms; clock.t < end; ) {
      clock.t += 500;
      if (clock.t - startedAt >= opensAfter) for (const s of seats.values()) s.transport = "open";
      for (const timer of timers) {
        if (timer.cleared || clock.t < timer.next) continue;
        timer.next += timer.every;
        timer.fn();
      }
    }
  };
  return { advance, timers, written };
}

for (const seconds of [1, 8]) {
  test(`a fresh install says "ready" when the service's stream opens after ${seconds} s`, async () => {
    let s;
    let runner;
    s = setup({ names: ["Alpha"], wrapFetch: withTickets,
      onStart: () => (runner ??= startedRunner({ clock: s.clock, home: s.home, opensAfter: seconds * 1000 })),
      deps: { sleep: async (ms) => {
        if (runner) return runner.advance(ms);
        s.clock.t += ms;
        answer(++s.state.polls);
      } } });
    const answer = (n) => { if (n === 1) { s.person.approveComputer(); s.person.grant(ALPHA); } };
    assert.equal(await s.go(), 0, s.io.text());
    assert.ok(s.io.out.includes("  ✓ Alpha: ready, mail wakes it from now on"), s.io.text());
    // The quick look ends after 30 s, keeps no process alive, and an unchanged report is not rewritten.
    runner.advance(40_000);
    const quick = runner.timers.filter((t) => t.every === 2000);
    assert.deepEqual(quick.map((t) => [t.cleared, t.unrefed]), [[true, true]]);
    assert.ok(runner.written.filter((at) => at < 30_000).length === 2, `written at ${runner.written}`);
  });
}

// Allowed on its page, which names no Orca bot: before `connect` runs, or between its look and its request.
for (const when of ["before connect runs", "while connect asks"]) {
  test(`a bot allowed on its page ${when} ends "ready"`, async () => {
    const onPage = { agent_id: AGENT_BETA, slug: "beta", name: "Beta", runtime: "claude" };
    let s;
    let asked = 0;
    s = setup({
      names: ["Alpha", "Beta"], enrolled: when === "before connect runs" ? [ALPHA, onPage] : [ALPHA], seats: [ALPHA_SEAT],
      wrapFetch: (fetchImpl) => withTickets(async (url, init) => {
        if (!String(url).endsWith("/approval-request")) return fetchImpl(url, init);
        asked++;
        s.person.grant(onPage);
        return new Response(JSON.stringify({ error: "no_bots_to_add" }), { status: 409, headers: { "content-type": "application/json" } });
      }),
    });
    assert.equal(await s.go(), 0, s.io.text());
    assert.ok(s.io.out.includes("  ✓ Beta: ready, mail wakes it from now on"), s.io.text());
    assert.doesNotMatch(s.io.text(), /will not take a request/);
    assert.equal(asked, when === "before connect runs" ? 0 : 1);
  });
}
