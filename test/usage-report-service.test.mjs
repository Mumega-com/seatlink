// The real background service with usage reports on and off: a made-up Orca, a stand-in mupot, and mail
// that has to wake the bot whatever the usage door does.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { computerWith, until } from "./fixtures/real-service.mjs";
import { aid, bot, seat } from "./fixtures/computer.mjs";

const MAIL = "ada@private.example";
const claude = () => ({ status: "ok", updatedAt: Date.now() - 60_000, session: null, monthly: null, weekly: { usedPercent: 44, windowMinutes: 10080, resetsAt: Date.now() + 86_400_000 }, planType: "plan-max-20x" });

// 300 times faster: the first report is due after a fifth of a second.
async function serviceWith(t, config, usage) {
  const c = await computerWith(t, { fast: 300, bots: [bot("Alpha")], seats: [seat("Alpha", 1)], granted: [[aid(1), "Alpha"]], config, usage, accounts: { claude: { accounts: [{ email: MAIL }] }, rateLimits: { claude: claude() } } });
  // A Herdr seatlink that runs on the computer of the person testing serves somebody else, not Alpha.
  const roster = path.join(c.home, ".local/share/mupot-seatlink/bridge");
  fs.mkdirSync(roster, { recursive: true });
  fs.writeFileSync(path.join(roster, "seats.json"), JSON.stringify({ seats: [{ mupot_agent_id: aid(99) }] }));
  c.service.start();
  return c;
}

for (const [what, usage, says] of [
  ["takes the report", undefined, /usage reports: mupot has the latest readings/],
  ["has the door switched off", { status: 404, body: { error: "usage_gearbox_off" } }, /usage reports: mupot does not take usage reports/],
  ["never answers the report", { hang: true }, null],
  ["keeps an older reading", { status: 200, body: { ok: true, stored: false } }, /usage reports: mupot has the latest readings/],
  ["does not accept the signature", { status: 401, body: { error: "unauthorized" } }, /did not accept this computer's signature/],
  ["has not approved the computer", { status: 403, body: { error: "not_granted" } }, /flight control/],
  ["cannot check the approval", { status: 503, body: { error: "grant_check_unavailable" } }, /\(grant_check_unavailable\)/],
  ["cannot store the reading", { status: 503, body: { error: "usage_unavailable" } }, /\(usage_unavailable\)/],
  ["says the nonce was used", { status: 409, body: { error: "replay" } }, /\(replay\)/],
  ["does not accept the request's form", { status: 400, body: { error: "bad_request" } }, /did not accept the form/],
]) {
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

test("without the setting, or with anything but true, Orca is not asked and nothing is sent", async (t) => {
  await Promise.all([{}, { usage_report: "true" }].map(async (config) => {
    const c = await serviceWith(t, config);
    assert.ok(await until(() => /started:/.test(c.service.out), 15_000), c.service.out);
    await new Promise((r) => setTimeout(r, 1_500)); // seven and a half minutes
    assert.deepEqual(c.pot.usage, []);
    assert.ok(!fs.existsSync(path.join(c.home, "account-asked")));
    assert.doesNotMatch(c.service.out, /usage/);
    const state = path.join(c.home, ".mupot-bridge/orca-seatlink/service-status.json");
    assert.ok(!("usage" in JSON.parse(fs.readFileSync(state, "utf8"))), "the status file has no new key");
  }));
});
