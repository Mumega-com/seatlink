// A refused/failed inbox stream is retried forever (never "stopping this seat"),
// a long auth-failure run raises one ALERT, and a seat with no open stream for 10+ minutes alerts.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openInboxStream, backoffDelay, SSE_BACKOFF_MAX_MS } from "../lib/mupot.mjs";
import { makeAlerter, ALERT_NOTIFY_ENV } from "../lib/alerts.mjs";
import { Seat } from "../lib/seat.mjs";
import { createSeatlink } from "../lib/service.mjs";
process.umask(0o077); // token files must not be group/world readable (readToken refuses them)

const TMP = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "sse-retry-"));
const tokenFile = path.join(TMP, "token");
fs.writeFileSync(tokenFile, "test-fixture-only");
const spec = { seat: "bravo", mupot_agent_id: "a9423609", mupot_token_file: tokenFile, auth_mode: "bearer" };

const refused = (status) => ({ status, ok: false });
// A 200 stream that delivers `frames` then stays open until the signal aborts (like a live SSE).
function openStream(frames, signal) {
  let i = 0;
  const enc = new TextEncoder();
  return {
    status: 200,
    ok: true,
    body: {
      getReader: () => ({
        read: () =>
          i < frames.length
            ? Promise.resolve({ done: false, value: enc.encode(frames[i++]) })
            : new Promise((_res, rej) => signal.addEventListener("abort", () => rej(new Error("aborted")), { once: true })),
      }),
    },
  };
}
const frame = (seq) => `data: ${JSON.stringify({ type: "message", message: { id: `m${seq}`, seq, from_agent: "alpha" } })}\n\n`;

function rig(fetchPlan, extra = {}) {
  const ac = new AbortController();
  const logs = [];
  const delays = [];
  const hints = [];
  const states = [];
  let calls = 0;
  const run = openInboxStream({
    spec,
    api: "https://pot.example",
    getSince: () => 0,
    onHints: (h) => hints.push(...h),
    log: (l) => logs.push(l),
    signal: ac.signal,
    random: () => 1, // no jitter: delay == ceiling, deterministic
    sleep: async (ms) => { delays.push(ms); },
    onState: (s) => states.push(s),
    fetchImpl: async () => {
      const step = fetchPlan(++calls, ac);
      if (step instanceof Error) throw step;
      return step;
    },
    ...extra,
  });
  return { run, ac, logs, delays, hints, states, calls: () => calls };
}

test("a transient 401 is retried and the stream reopens and delivers (never 'stopping this seat')", async () => {
  const r = rig((n, ac) => {
    if (n === 1) return refused(401);
    if (n === 2) {
      const s = openStream([frame(7)], ac.signal);
      queueMicrotask(() => setTimeout(() => ac.abort(), 20)); // let the frame through, then stop the test
      return s;
    }
    return refused(500);
  });
  await r.run;
  assert.equal(r.hints.length, 1, "mail delivered after the 401");
  assert.equal(r.hints[0].seq, 7);
  assert.ok(r.logs.some((l) => /refused \(HTTP 401\); retry in 1000ms/.test(l)), r.logs.join("\n"));
  assert.ok(!r.logs.some((l) => /stopping this seat/.test(l)));
  assert.deepEqual(r.states.slice(0, 2), ["retry:HTTP 401", "open"]);
});

test("repeated 401: backoff grows to the cap, ONE alert after 10 refusals, retries never stop", async () => {
  const alerts = [];
  const alert = { alert: (k, t) => { alerts.push({ k, t }); return true; }, clear: () => {} };
  const r = rig((n, ac) => { if (n > 14) ac.abort(); return refused(401); }, { alert });
  await r.run;
  assert.ok(r.calls() >= 14, "kept retrying past the alert");
  assert.equal(alerts.filter((a) => a.k === "sse-auth:bravo").length, 5, "alert() is called on each refusal >= 10 (the alerter dedupes)");
  assert.equal(alerts[0].t.includes("refused 10 times in a row"), true, alerts[0].t);
  assert.ok(Math.max(...r.delays) <= SSE_BACKOFF_MAX_MS, "capped");
  assert.equal(r.delays[0], 1000);
  assert.equal(r.delays.at(-1), SSE_BACKOFF_MAX_MS);
  assert.ok(r.delays.every((d, i) => i === 0 || d >= r.delays[i - 1]), "non-decreasing without jitter");
});

test("the alerter dedupes an episode, pushes only when the env var enables it, and survives a broken notifier", async () => {
  const lines = [];
  const sent = [];
  const off = makeAlerter({ log: (l) => lines.push(l), notify: async (m) => { sent.push(m); }, env: {} });
  assert.equal(off.alert("k", "seat x down"), true);
  assert.equal(off.alert("k", "seat x down"), false, "same episode: one line");
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(lines, ["ALERT seat x down"]);
  assert.equal(sent.length, 0, "log only unless MUPOT_SEATLINK_ALERT_NOTIFY=1");
  off.clear("k");
  assert.equal(off.alert("k", "seat x down again"), true, "a cleared episode can alert again");

  const on = makeAlerter({ log: () => {}, notify: async (m) => { sent.push(m); throw new Error("script missing"); }, env: { [ALERT_NOTIFY_ENV]: "1" } });
  assert.equal(on.alert("k2", "seat y down"), true);
  await new Promise((r) => setImmediate(r));
  assert.equal(sent.length, 1);
  assert.equal(sent[0].key, "k2");
  assert.match(sent[0].body, /^seatlink ALERT: seat y down/);
});

test("5xx and network errors also back off with jitter inside [50%,100%] of the ceiling", async () => {
  assert.equal(backoffDelay(0, { random: () => 0 }), 500);
  assert.equal(backoffDelay(0, { random: () => 1 }), 1000);
  assert.equal(backoffDelay(40, { random: () => 1 }), SSE_BACKOFF_MAX_MS);
  const r = rig((n, ac) => { if (n > 3) ac.abort(); return n === 1 ? refused(503) : n === 2 ? new Error("ECONNRESET") : refused(502); });
  await r.run;
  assert.deepEqual(r.delays.slice(0, 3), [1000, 2000, 4000]);
});

test("consumer down: a seat with no open stream for 10+ minutes raises ONE alert; reopening clears it", () => {
  let t = 1_000_000;
  const lines = [];
  const alerter = makeAlerter({ log: (l) => lines.push(l), env: {}, now: () => t });
  const seat = new Seat({
    spec, fleet: "f", live: true, orca: {}, registry: {}, receipt: () => {}, setCursor: () => {}, log: () => {},
    alert: alerter, clock: () => t,
  });
  seat.setTransport("retry:HTTP 401");
  t += 9 * 60_000;
  assert.equal(seat.watchStream(), false, "9 minutes is not yet an alert");
  t += 2 * 60_000;
  assert.equal(seat.watchStream(), true);
  assert.equal(seat.watchStream(), false, "one ALERT line, not one per tick");
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^ALERT seat bravo: no open inbox stream for 11 min/);
  seat.setTransport("open");
  t += 60 * 60_000;
  assert.equal(seat.watchStream(), false, "open stream: nothing to say");
  seat.setTransport("closed");
  t += 11 * 60_000;
  assert.equal(seat.watchStream(), true, "a new outage alerts again");
});

test("service watchdog: a seat that never opened (refused config) alerts through the service tick", async () => {
  const lines = [];
  const config = { stream_watch_ms: 0, fleets: [{ name: "f", host: "h", mode: "live", auth_mode: "typo", seats: [{ seat: "bravo", mupot_agent_id: "a1" }] }] };
  const svc = createSeatlink({ config, orca: {}, log: (l) => lines.push(l), host: "h", registry: {}, herdrRunning: () => false, alerter: makeAlerter({ log: (l) => lines.push(l), env: {} }) });
  await svc.start();
  assert.equal(svc.watchStreams(Date.now()), 0, "just started: no alert yet");
  assert.equal(svc.watchStreams(Date.now() + 11 * 60_000), 1);
  assert.ok(lines.some((l) => /^ALERT seat bravo: no open inbox stream/.test(l)), lines.join("\n"));
  svc.stop();
});
