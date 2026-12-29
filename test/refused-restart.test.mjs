// The restart rule for a refused seat whose agent mupot lists: never for one listed from the start.
import test from "node:test";
import assert from "node:assert/strict";
import { computerWith, until } from "./fixtures/real-service.mjs";
import { aid, bot, seat } from "./fixtures/computer.mjs";

test("listed by mupot and still refused by the channel: one restart, not a restart every few minutes", { skip: process.platform !== "linux" }, async (t) => {
  const c = await computerWith(t, { bots: [bot("Alpha"), bot("Beta"), bot("Gamma")], seats: [seat("Alpha", 1), seat("Beta", 2)], granted: [[aid(2), "Beta"]], ticketNo: [aid(1)] });
  c.service.start();
  assert.ok(await until(() => c.pot.asked.length > 0, 15_000), c.service.out);
  c.pot.allow(aid(1), "Alpha");
  await new Promise((r) => setTimeout(r, 12_000)); // 12 minutes of the service's clock
  assert.equal(c.service.restarts, 1, c.service.out);
});
