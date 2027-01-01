import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { mupot, HOST_ID } from "./hub.mjs";
import { createHostKey, publicKeyX } from "../../lib/setup/hostkey.mjs";
import { MANAGED_BY } from "../../lib/grant-seats.mjs";

export const ROOT = path.join(import.meta.dirname, "../..");
export const until = async (what, ms) => {
  for (const end = Date.now() + ms; !what(); ) {
    if (Date.now() > end) return false;
    await new Promise((r) => setTimeout(r, 50));
  }
  return true;
};

// A computer for the real programs: a config, an orca that lists `bots`, a stand-in mupot and the
// real background service, started again when it asks for that. `fast`: how many times faster its
// timers and its age run. `config`: more top-level settings. `accounts`: what `orca account list`
// answers. What the service tells a bot is kept in `sends()`.
export async function computerWith(t, { bots, seats, fast = 60, config = {}, accounts = {}, usage, ...pots }) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "seatlink-link-"));
  const dir = path.join(home, ".config/orca-seatlink");
  const tools = path.join(home, "tools");
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(tools);
  const keyFile = path.join(dir, "host-key.jwk");
  createHostKey(keyFile);
  const pot = await mupot(publicKeyX(keyFile), { ...pots, usageDoor: usage });
  t.after(pot.close);
  const list = JSON.stringify({ ok: true, result: { bots } });
  const sent = path.join(home, "sent");
  fs.writeFileSync(path.join(home, "accounts.json"), JSON.stringify({ ok: true, result: accounts }));
  fs.writeFileSync(path.join(tools, "orca"), `#!/bin/sh\ncase "$*" in\n"orchestration send"*) printf '%s\\n' "$*" >> '${sent}'; echo '{"ok":true,"result":{"message":{"id":"msg_1"}}}' ;;\n*--help*) echo 'Usage: orca bot list [--json]' ;;\n"bot list"*) echo '${list}' ;;\n"account list"*) touch '${path.join(home, "account-asked")}'; cat '${path.join(home, "accounts.json")}' ;;\nesac\n`, { mode: 0o755 });
  const file = path.join(dir, "fleets.json");
  fs.writeFileSync(file, JSON.stringify({ config_version: 1, serve: "headless", serve_lock: true, mupot_tenant: "mumega", ...config, fleets: [{ name: "f", managed_by: MANAGED_BY, host: "example-host", host_agent_id: HOST_ID, host_key_file: keyFile, mode: "live", transport: "channel", auth_mode: "oauth-harness", seats }] }, null, 1));
  const env = { HOME: home, PATH: `${tools}:/usr/bin:/bin`, ORCA_SEATLINK_HOST: "example-host", NODE_OPTIONS: `--import ${path.join(import.meta.dirname, "loopback.mjs")}`, TEST_HUB: pot.url, TEST_FAST: String(fast) };
  const service = { out: "", code: null, restarts: 0, child: null };
  service.start = () => {
    service.child = spawn(process.execPath, [path.join(ROOT, "run-headless.mjs")], { env, cwd: home });
    service.child.stdout.on("data", (x) => (service.out += x));
    service.child.stderr.on("data", (x) => (service.out += x));
    service.child.on("close", (code) => (code === 76 ? (service.restarts++, service.restarts < 20 && service.start()) : (service.code = code)));
  };
  service.stop = () => new Promise((r) => { const c = service.child; c.removeAllListeners("close"); if (c.exitCode !== null || c.signalCode !== null) return r(); c.once("close", r); c.kill("SIGKILL"); });
  t.after(() => service.child && service.stop());
  return { home, pot, file, service, sends: () => (fs.existsSync(sent) ? fs.readFileSync(sent, "utf8") : "") };
}
