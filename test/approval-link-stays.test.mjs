// The link `connect` shows is the one that stays open: the service must not ask for a different list
// before the channel has answered for the seats of this computer.
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { computerWith, until, ROOT } from "./fixtures/real-service.mjs";
import { aid, bot, fakeRun, seat, world } from "./fixtures/computer.mjs";
import { main as cliMain } from "../lib/setup/cli.mjs";
import { makeTestIo } from "../lib/setup/io.mjs";

test("connect shows a link; the service it starts, and every later start, leave that link open", { skip: process.platform !== "linux" }, async (t) => {
  const bots = [bot("Alpha"), bot("Beta"), bot("Gamma")];
  const c = await computerWith(t, { bots, seats: [seat("Alpha", 1), seat("Beta", 2)], granted: [[aid(2), "Beta"]], ticketMs: 300 });
  const w = world({ bots });
  const io = makeTestIo();
  io.interactive = false;
  const code = await cliMain(["connect", "--url", "https://mupot.mumega.com", "--tenant", "mumega", "--no-open"], {
    io, home: c.home, env: { HOME: c.home }, siblingConfig: "/nonexistent/fleets.json", platform: "linux", uid: process.getuid(), hostName: "example-host", orcaCli: "/usr/bin/orca", node: "/usr/bin/node", nodeVersion: "v22.14.0",
    pluginDir: ROOT, stateDir: path.join(c.home, "state"), run: fakeRun(w), now: Date.now, sleep: async () => {},
    fetchImpl: (url, init = {}) => fetch(`${c.pot.url}/pot${new URL(String(url)).pathname}`, { method: init.method, headers: init.headers, body: init.body }),
  });
  assert.equal(code, 0, io.text());
  assert.equal(c.pot.links.length, 1, io.text());
  for (const start of [1, 2]) {
    const before = c.pot.links.length;
    c.service.start();
    assert.ok(await until(() => c.pot.links.length > before, 15_000), `start ${start} asked nothing:\n${c.service.out}`);
    await new Promise((r) => setTimeout(r, 3_000));
    await c.service.stop();
  }
  assert.deepEqual([...new Set(c.pot.links)], [c.pot.links[0]], `${JSON.stringify(c.pot.asked.map((a) => a.map((b) => b.name)))}\n${c.service.out}`);
});
