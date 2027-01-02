// For the usage report service tests: a computer whose real background service is started, and the
// check that mail wakes the bot whatever the usage door answers.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { computerWith, until } from "./real-service.mjs";
import { aid, bot, seat } from "./computer.mjs";

export const MAIL = "ada@private.example";
const claude = () => ({ status: "ok", updatedAt: Date.now() - 60_000, session: null, monthly: null, weekly: { usedPercent: 44, windowMinutes: 10080, resetsAt: Date.now() + 86_400_000 }, planType: "plan-max-20x" });

// 300 times faster: the first report is due after a fifth of a second.
export async function serviceWith(t, config, usage) {
  const c = await computerWith(t, { fast: 300, bots: [bot("Alpha")], seats: [seat("Alpha", 1)], granted: [[aid(1), "Alpha"]], config, usage, accounts: { claude: { accounts: [{ email: MAIL }] }, rateLimits: { claude: claude() } } });
  // A Herdr seatlink that runs on the computer of the person testing serves somebody else, not Alpha.
  const roster = path.join(c.home, ".local/share/mupot-seatlink/bridge");
  fs.mkdirSync(roster, { recursive: true });
  fs.writeFileSync(path.join(roster, "seats.json"), JSON.stringify({ seats: [{ mupot_agent_id: aid(99) }] }));
  c.service.start();
  return c;
}

export function wakesWhateverTheDoorSays(cases) {
  for (const [what, usage, says] of cases) {
    test(`mupot ${what}: mail wakes the bot all the same, and the service goes on`, async (t) => {
      const c = await serviceWith(t, { usage_report: true }, usage);
      assert.ok(await until(() => c.pot.usage.length > 0 && (!says || says.test(c.service.out)), 15_000), c.service.out);
      c.pot.sendMail();
      assert.ok(await until(() => /bot:bot-alpha/.test(c.sends()), 15_000), c.service.out);
      assert.deepEqual([c.service.code, c.service.restarts], [null, 0], c.service.out);
      const report = JSON.parse(c.pot.usage[0].payload);
      assert.deepEqual([Object.keys(report), report.pool, report.used_percent], [["schema", "pool", "used_percent", "resets_at", "read_at"], "claude-week", 44]);
      assert.ok(!(JSON.stringify(c.pot.usage) + c.service.out).includes(MAIL));
    });
  }
}
