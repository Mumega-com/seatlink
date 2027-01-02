// The real background service with usage reports on and off: a made-up Orca, a stand-in mupot, and
// mail that has to wake the bot whatever the usage door does. The refusals are in
// usage-report-refusals.test.mjs: a file each, so that a busy computer stays inside the time limit.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { until } from "./fixtures/real-service.mjs";
import { serviceWith, wakesWhateverTheDoorSays } from "./fixtures/usage-service.mjs";

wakesWhateverTheDoorSays([
  ["takes the report", undefined, /usage reports: mupot has the latest readings/],
  ["has the door switched off", { status: 404, body: { error: "usage_gearbox_off" } }, /usage reports: mupot does not take usage reports/],
  ["never answers the report", { hang: true }, null],
]);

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
