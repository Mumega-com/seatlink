// The real programs: a seat that mupot's channel turns away once, while mupot lists its agent, is
// tried again by the service itself, and the mail that arrived meanwhile is told.
import test from "node:test";
import assert from "node:assert/strict";
import { computerWith, until } from "./fixtures/real-service.mjs";
import { aid, bot, seat } from "./fixtures/computer.mjs";

test("one ticket refused: the service restarts by itself once it is an hour old, and the waiting mail is told", { skip: process.platform !== "linux" }, async (t) => {
  // 600 times faster: the hour is six seconds.
  const c = await computerWith(t, { fast: 600, bots: [bot("Alpha"), bot("Beta")], seats: [seat("Alpha", 1), seat("Beta", 2)], granted: [[aid(1), "Alpha"], [aid(2), "Beta"]], ticketNoOnce: [aid(1)] });
  c.service.start();
  assert.ok(await until(() => c.pot.asked !== null && /not granted to host/.test(c.service.out), 10_000), c.service.out);
  c.pot.sendMail();
  assert.equal(c.sends(), "");
  assert.ok(await until(() => /bot:bot-alpha/.test(c.sends()), 20_000), c.service.out);
  assert.equal(c.service.restarts, 1, c.service.out);
  assert.equal(c.service.out.split("at two looks in a row").length - 1, 1, c.service.out);
  assert.doesNotMatch(c.service.out, /mupot approved/);
});
