// The README's line on a Linux computer with the desktop Orca app, and then the background service as
// systemd starts it. The command line of that app names itself in its help after ORCA_CLI_COMMAND,
// which Orca's own terminals set and a service does not have. The stand-in does the same. The release
// server, mupot and the service manager are stand-ins too; the package is this checkout's.
import { spawnOwned } from "./fixtures/owned.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { approvalServer } from "./fixtures/approval-server.mjs";
import { renderInstall } from "../scripts/install-script.mjs";
import { VERSION, computer, pack, run, sha, which } from "./fixtures/installer.mjs";

const canWalk = { skip: process.platform !== "linux" || !which("script") };
const HOST_ID = "11111111-2222-4333-8444-555555555555";
const AGENT = "aaaaaaaa-0000-4000-8000-000000000001";
const LOOPBACK = path.join(import.meta.dirname, "fixtures/loopback.mjs");

const until = async (what, ms) => {
  for (const end = Date.now() + ms; !what(); ) {
    if (Date.now() > end) return false;
    await new Promise((r) => setTimeout(r, 100));
  }
  return true;
};

async function releaseAndMupot(bytes) {
  const pot = approvalServer({ tenant: "mumega", publicOrigin: "https://mupot.mumega.com", v1Only: true, allowAddBots: true });
  const hints = [];
  const tickets = {};
  const server = http.createServer(async (req, res) => {
    let body = "";
    for await (const c of req) body += c;
    const u = new URL(req.url, "http://hub");
    const json = (o) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
    if (u.pathname === `/download/v${VERSION}/mupot-seatlink-${VERSION}.tgz`) return void res.writeHead(200).end(bytes);
    if (u.pathname === "/admin/ticket") return json(tickets[u.searchParams.get("t")] ?? []);
    if (u.pathname === "/admin/hints") return json(hints.filter((h) => h.seq > Number(u.searchParams.get("since"))));
    if (u.pathname === "/pot/api/fleet/events/ticket") {
      const { agents } = JSON.parse(body);
      const ticket = `tk-${crypto.randomUUID()}`;
      tickets[ticket] = agents;
      return json({ ticket, agents, refused: [] });
    }
    if (!u.pathname.startsWith("/pot/")) return void res.writeHead(404).end();
    const r = await pot.fetchImpl(`https://mupot.mumega.com${u.pathname.slice(4)}`, { method: req.method, headers: req.headers, body });
    res.writeHead(r.status, { "content-type": "application/json" });
    res.end(await r.text());
    // The person approves the computer and the bot in the browser, a moment after it asked.
    if (u.pathname.endsWith("approval-request") && r.status === 200) {
      setTimeout(() => {
        pot.register(JSON.parse(body).x, HOST_ID);
        pot.whoami.grant(HOST_ID, { agent_id: AGENT, slug: "alpha", name: "Alpha", runtime: "claude-code", orca_bot_id: null });
      }, 300);
    }
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  server.unref();
  const sendMail = () => hints.push({ id: `m-${hints.length + 1}`, seq: hints.length + 1, agent: AGENT, kind: "message", from_agent: "someone", created_at: new Date().toISOString() });
  return { url: `http://127.0.0.1:${server.address().port}`, sendMail, close: () => { server.closeAllConnections(); server.close(); } };
}

// The computer after the line was typed into a terminal inside Orca.
async function installed() {
  const c = computer();
  const bytes = pack(VERSION, { realCli: true });
  const hub = await releaseAndMupot(bytes);
  // `orca` is only in Orca's own folder, which its terminals have on PATH, with the variable.
  fs.rmSync(path.join(c.tools, "orca"));
  const shim = path.join(c.home, ".config/orca/linux-orca-cli-shim");
  fs.mkdirSync(shim, { recursive: true });
  const woke = path.join(c.d, "woke");
  fs.writeFileSync(path.join(shim, "orca"), `#!/bin/sh
name=orca-ide
[ -n "$ORCA_CLI_COMMAND" ] && name=orca
case "$*" in
  *--help*) printf '%s bot list\\n\\nUsage: %s bot list [--json]\\n' "$name" "$name" ;;
  "bot list"*) echo '{"ok":true,"result":{"bots":[{"id":"bot-alpha","name":"Alpha","agent":"claude","paused":false}]}}' ;;
  "orchestration send"*) echo woken >> '${woke}'; echo '{"ok":true,"result":{"message":{"id":"msg_0123456789ab"}}}' ;;
esac
`, { mode: 0o755 });
  c.env = { ...c.env, NODE_OPTIONS: `--import ${LOOPBACK}`, TEST_HUB: hub.url, ORCA_SEATLINK_HOST: "example-host" };
  const script = path.join(c.d, "install.sh");
  fs.writeFileSync(script, renderInstall({ version: VERSION, sha256: sha(bytes), base: `${hub.url}/download` }));
  const terminal = { ...c, env: { ...c.env, PATH: `${shim}:${c.tools}`, ORCA_CLI_COMMAND: path.join(shim, "orca") } };
  // The stand-in service manager runs nothing: say what the started service would.
  const state = c.env.ORCA_SEATLINK_STATE;
  fs.mkdirSync(state, { recursive: true });
  fs.writeFileSync(path.join(state, "service-status.json"), JSON.stringify({ version: VERSION, at: new Date().toISOString(), seats: [{ seat: "alpha", transport: "open" }] }));
  const line = await run(terminal, "", { cmd: `script -qec 'cat ${script} | sh' /dev/null` });
  const unit = path.join(c.home, ".config/systemd/user/mupot-seatlink.service");
  // As systemd does: the program and the environment of the service file, nothing of the terminal's.
  const startService = (extra = {}) => {
    const text = fs.readFileSync(unit, "utf8");
    const [, node, program] = /ExecStart="([^"]+)" "([^"]+)"/.exec(text);
    const env = { ...c.env, ...extra };
    for (const m of text.matchAll(/^Environment="?([A-Z_]+)=([^"\n]*)/gm)) env[m[1]] = m[2];
    const service = { out: "", code: null, child: null };
    const start = () => {
      service.child = spawnOwned([program], { env, cwd: c.home }, node);
      service.child.stdout.on("data", (x) => (service.out += x));
      service.child.stderr.on("data", (x) => (service.out += x));
      // Exit 76 is the service asking to be started again.
      service.child.on("close", (code) => (code === 76 ? start() : (service.code = code)));
    };
    start();
    service.stop = () => { service.child.removeAllListeners("close"); service.child.kill("SIGKILL"); };
    return service;
  };
  return { c, hub, line, startService, woke: () => fs.existsSync(woke) };
}

test("the README's line in a terminal inside the desktop Orca, then the service without its variable: the bot is woken", canWalk, async (t) => {
  const w = await installed();
  t.after(w.hub.close);
  assert.equal(w.line.code, 0, w.line.out);
  const service = w.startService();
  t.after(service.stop);
  await until(() => /started:/.test(service.out), 15_000);
  w.hub.sendMail();
  assert.ok(await until(w.woke, 10_000), `the bot was not woken. The service said:\n${service.out}`);
});

// With the fleet `connect` manages the service first looks up its bots; with one made by hand the
// first thing to start `orca` is the service's own timer.
for (const byHand of [false, true]) {
  test(`the service goes on when the system refuses to start orca (${byHand ? "a fleet made by hand" : "the fleet connect made"})`, canWalk, async (t) => {
    const w = await installed();
    t.after(w.hub.close);
    if (byHand) {
      const file = path.join(w.c.home, ".config/orca-seatlink/fleets.json");
      const config = JSON.parse(fs.readFileSync(file, "utf8"));
      for (const fleet of config.fleets) delete fleet.managed_by;
      fs.writeFileSync(file, JSON.stringify(config));
    }
    const flag = path.join(w.c.d, "refuse");
    fs.writeFileSync(flag, "");
    // Fast timers, so the service's own question (every 20 s) comes within the test.
    const service = w.startService({ TEST_REFUSE: flag, TEST_FAST: "100" });
    t.after(service.stop);
    await until(() => service.code !== null || /started:/.test(service.out), 15_000);
    await new Promise((r) => setTimeout(r, 1_500));
    assert.equal(service.code, null, `the service ended:\n${service.out}`);
    assert.match(service.out, /orca at .*linux-orca-cli-shim\/orca could not be started \(ETXTBSY\)/);
  });
}
