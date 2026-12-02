// One place for "this needs a human" lines. An ALERT is always logged. It is ALSO pushed through the
// approved operator script (lib/operator-notify.mjs, config "operator_notify_script") only when the
// environment variable below is "1", so a fresh install never messages anyone by surprise.
//
// Each key alerts once per episode: the caller clears the key when the condition ends, and a
// still-open episode repeats at most every `repeatMs` (default 6h) so a long outage is not silent
// but is not a flood either. Alert bodies carry seat names, counts and codes only - never tokens,
// message bodies or terminal output.

export const ALERT_NOTIFY_ENV = "MUPOT_SEATLINK_ALERT_NOTIFY";
const SIX_HOURS_MS = 6 * 60 * 60 * 1000;
const MAX_BODY_CHARS = 1_000;

export function makeAlerter({ log, notify = null, env = process.env, now = Date.now, repeatMs = SIX_HOURS_MS } = {}) {
  const open = new Map(); // key -> last alert time
  return {
    /** @returns {boolean} true when an ALERT line was emitted (false = deduplicated). */
    alert(key, text) {
      const last = open.get(key);
      if (last !== undefined && now() - last < repeatMs) return false;
      open.set(key, now());
      log(`ALERT ${text}`);
      if (notify && env[ALERT_NOTIFY_ENV] === "1") {
        const body = `seatlink ALERT: ${text}`.slice(0, MAX_BODY_CHARS);
        Promise.resolve()
          .then(() => notify({ key, body }))
          .catch(() => {}); // a broken notifier must never break delivery; the log line stands
      }
      return true;
    },
    clear(key) {
      open.delete(key);
    },
    isOpen: (key) => open.has(key),
  };
}
