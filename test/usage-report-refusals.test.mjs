// The real background service while mupot refuses usage reports: mail wakes the bot all the same.
import { wakesWhateverTheDoorSays } from "./fixtures/usage-service.mjs";

wakesWhateverTheDoorSays([
  ["keeps an older reading", { status: 200, body: { ok: true, stored: false } }, /usage reports: mupot has the latest readings/],
  ["does not accept the signature", { status: 401, body: { error: "unauthorized" } }, /did not accept this computer's signature/],
  ["has not approved the computer", { status: 403, body: { error: "not_granted" } }, /flight control/],
  ["cannot check the approval", { status: 503, body: { error: "grant_check_unavailable" } }, /\(grant_check_unavailable\)/],
  ["cannot store the reading", { status: 503, body: { error: "usage_unavailable" } }, /\(usage_unavailable\)/],
  ["says the nonce was used", { status: 409, body: { error: "replay" } }, /\(replay\)/],
  ["does not accept the request's form", { status: 400, body: { error: "bad_request" } }, /did not accept the form/],
]);
