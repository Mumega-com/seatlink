// Wake-failure classification: timeout / missing / stale (proven) / busy / permission / incomplete inventory.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { Seat } from "../lib/seat.mjs";
import { toHint } from "../lib/hints.mjs";
import { makeOrca } from "../lib/orca.mjs";
import {
  classifyIdleProbeError,
  classifyIdleProbeFailure,
  formatProbeFailureLog,
  hasStablePaneId,
  proveHandleState,
  probeSeats,
  stripEchoedTimeoutFlags,
} from "../lib/probe.mjs";

const spec = { seat: "seat-claude", mupot_agent_id: "5eed00c1", mupot_token_file: "/nonexistent" };
const hint = (seq) => toHint({ id: `m${seq}`, seq, from_agent: "alpha" });

test("stripEchoedTimeoutFlags removes --timeout-ms so argv cannot invent a timeout", () => {
  const raw = "Command failed: orca terminal wait --terminal term_old --for tui-idle --timeout-ms 1500 --json";
  assert.equal(stripEchoedTimeoutFlags(raw).includes("timeout-ms"), false);
  assert.equal(classifyIdleProbeError(new Error(raw)), "unknown");
});

test("classifyIdleProbeError: proven timeout codes and wait bodies still classify", () => {
  assert.equal(classifyIdleProbeError(new Error("orca terminal wait: timeout")), "timeout");
  assert.equal(classifyIdleProbeError(Object.assign(new Error("wait"), { code: "ETIMEDOUT" })), "timeout");
  assert.equal(classifyIdleProbeError(Object.assign(new Error("x"), { code: "timeout" })), "timeout");
  assert.equal(classifyIdleProbeError(new Error("probe timed out after 1500ms")), "timeout");
});

test("F1: real makeOrca exit 7 with echoed --timeout-ms is unknown, not timeout", async () => {
  const orca = makeOrca({
    cli: process.execPath,
    exec(cli, args, options, callback) {
      execFile(cli, ["-e", "process.exit(7)", "--", ...args], options, callback);
    },
  });
  let failure;
  try {
    await orca.isIdle("term_old");
  } catch (e) {
    failure = e;
  }
  assert.equal(failure.code, 7);
  assert.match(failure.message, /--timeout-ms/);
  assert.equal(classifyIdleProbeError(failure), "unknown");
});

test("classifyIdleProbeError: missing_handle needs terminal-subject evidence", () => {
  assert.equal(classifyIdleProbeError(new Error("terminal not found")), "missing_handle");
  assert.equal(classifyIdleProbeError(new Error("unknown terminal")), "missing_handle");
  assert.equal(classifyIdleProbeError(new Error("something odd from the runtime")), "unknown");
  // Generic "missing" is not terminal identity proof
  assert.equal(classifyIdleProbeError(new Error("required field missing")), "unknown");
});

test("F2: FORBIDDEN / permission missing is permission_denied, not missing_handle", () => {
  const e = Object.assign(new Error("orca terminal wait: required permission missing"), { code: "FORBIDDEN" });
  assert.equal(classifyIdleProbeError(e), "permission_denied");
  assert.notEqual(classifyIdleProbeError(e), "missing_handle");
  assert.match(formatProbeFailureLog("s", "permission_denied", "x"), /permission_denied/);
});

test("F3: empty/malformed list inventory is incomplete_inventory, not missing", async () => {
  const target = { handle: "term_old", worktreeId: "wt", tabId: "tab", leafId: "leaf" };
  const orca = makeOrca({
    cli: "unused",
    exec(_cli, _args, _options, callback) {
      callback(null, JSON.stringify({ ok: true, result: {} }));
    },
  });
  assert.deepEqual(await orca.listTerminals("wt"), []);
  assert.equal(await proveHandleState(orca, target), "incomplete_inventory");
});

test("proveHandleState: alive when handle still listed", async () => {
  const target = { handle: "term_1", worktreeId: "wt", tabId: "t", leafId: "l" };
  const orca = {
    async listTerminals() {
      return [{ handle: "term_1", tabId: "t", leafId: "l" }];
    },
  };
  assert.equal(await proveHandleState(orca, target), "alive");
});

test("proveHandleState: stale only when pane ids match a different handle", async () => {
  const target = { handle: "term_old", worktreeId: "wt", tabId: "t", leafId: "l" };
  const orca = {
    async listTerminals() {
      return [{ handle: "term_new", tabId: "t", leafId: "l" }];
    },
  };
  assert.equal(await proveHandleState(orca, target), "stale_handle");
});

test("proveHandleState: missing when non-empty list lacks handle and stable pane", async () => {
  const target = { handle: "term_old", worktreeId: "wt", tabId: "t", leafId: "l" };
  const orca = {
    async listTerminals() {
      return [{ handle: "other", tabId: "x", leafId: "y" }];
    },
  };
  assert.equal(await proveHandleState(orca, target), "missing_handle");
});

test("F4: without stable tab/leaf ids, a listed pane without ids is unknown (not stale)", async () => {
  const target = { handle: "term_old", worktreeId: "wt" }; // no tabId/leafId
  assert.equal(hasStablePaneId(target), false);
  const orca = {
    async listTerminals() {
      return [{ handle: "term_new", worktreeId: "wt" }]; // also no stable ids
    },
  };
  assert.equal(await proveHandleState(orca, target), "unknown");
});

test("F4 kill: forcing hasStablePaneId(target) open must not invent stale via undefined===undefined", async () => {
  // Documents the non-equivalence Bravo found: require hasStablePaneId on BOTH sides.
  const target = { handle: "term_old", worktreeId: "wt" };
  const listed = [{ handle: "term_new", worktreeId: "wt" }];
  const loose = listed.find((t) => t?.tabId === target.tabId && t?.leafId === target.leafId);
  assert.ok(loose, "loose undefined===undefined would falsely match");
  const tight = listed.find((t) => hasStablePaneId(t) && hasStablePaneId(target) && t.tabId === target.tabId && t.leafId === target.leafId);
  assert.equal(tight, undefined);
  assert.equal(await proveHandleState({ listTerminals: async () => listed }, target), "unknown");
});

test("proveHandleState: unknown when the list cannot be read", async () => {
  const target = { handle: "term_1", worktreeId: "wt", tabId: "t", leafId: "l" };
  const orca = {
    async listTerminals() {
      throw new Error("list failed");
    },
  };
  assert.equal(await proveHandleState(orca, target), "unknown");
});

function classifyRig({ isIdle, listTerminals, rebindResult } = {}) {
  const notices = [];
  const done = [];
  const logs = [];
  let rebinds = 0;
  let handle = "term_1";
  const orca = {
    async isIdle(h) {
      return isIdle(h);
    },
    async sendPrompt(_h, text) {
      notices.push(text);
      return { accepted: true, stages: ["turn_started"] };
    },
    async readTail() {
      return [];
    },
    async listTerminals(wt) {
      return listTerminals ? listTerminals(wt) : [{ handle, tabId: "t", leafId: "l", worktreeId: "wt" }];
    },
  };
  const registry = {
    lookup: () => ({ handle, worktreeId: "wt", tabId: "t", leafId: "l" }),
    rebind: async () => {
      rebinds++;
      if (rebindResult === null) return null;
      handle = "term_2";
      return rebindResult || { handle: "term_2", worktreeId: "wt", tabId: "t", leafId: "l" };
    },
  };
  const seat = new Seat({
    spec,
    fleet: "my-mac",
    live: true,
    orca,
    registry,
    receipt: () => {},
    setCursor: () => {},
    log: (l) => logs.push(l),
  });
  const service = {
    status: () => [{ seat: "seat-claude", mode: "live", pending: seat.queue.size, agent: seat.status, deliveries: seat.deliveries }],
    onAgentStatus: ({ state }) => {
      done.push(state);
      seat.onStatus(state);
    },
  };
  return {
    seat,
    service,
    orca,
    registry,
    notices,
    done,
    logs,
    get rebinds() {
      return rebinds;
    },
  };
}

test("timeout leaves mail pending, does not rebind, and never says stale", async () => {
  const r = classifyRig({
    isIdle: async () => {
      throw new Error("orca terminal wait: timeout");
    },
  });
  r.seat.onStatus("working");
  r.seat.onHints([hint(1)]);
  await r.seat.chain;

  await probeSeats({ service: r.service, registry: r.registry, orca: r.orca, log: (l) => r.logs.push(l) });
  await r.seat.chain;

  assert.equal(r.rebinds, 0, "timeout must not trigger stale recovery");
  assert.deepEqual(r.done, []);
  assert.equal(r.seat.queue.size, 1, "cursor/mail stay pending");
  assert.equal(r.notices.length, 0);
  assert.ok(r.logs.some((l) => /idle probe timeout/.test(l)));
  assert.equal(r.logs.some((l) => /stale handle/.test(l)), false);
});

test("F1 integration: exit-7 false timeout still recovers via proven replacement pane", async () => {
  const target = { handle: "term_old", worktreeId: "wt", tabId: "tab", leafId: "leaf" };
  let rebinds = 0;
  let done = 0;
  const orca = makeOrca({
    cli: process.execPath,
    exec(cli, args, options, callback) {
      if (args[1] === "list") {
        return callback(null, JSON.stringify({ ok: true, result: { terminals: [{ ...target, handle: "term_new" }] } }));
      }
      if (args.includes("term_new")) {
        return callback(null, JSON.stringify({ ok: true, result: { wait: { satisfied: true } } }));
      }
      execFile(cli, ["-e", "process.exit(7)", "--", ...args], options, callback);
    },
  });
  const service = {
    seats: new Map([["seat", { opts: {} }]]),
    status: () => [{ seat: "seat", pending: 1, mode: "live", deliveries: 0 }],
    onAgentStatus: () => {
      done++;
    },
  };
  const registry = {
    lookup: () => target,
    rebind: async () => {
      rebinds++;
      return { ...target, handle: "term_new" };
    },
  };
  await probeSeats({ service, registry, orca });
  assert.equal(rebinds, 1);
  assert.equal(done, 1);
});

test("busy deferral (isIdle false) leaves pending without rebind or stale log", async () => {
  const r = classifyRig({
    isIdle: async () => false,
  });
  r.seat.onStatus("working");
  r.seat.onHints([hint(1)]);
  await r.seat.chain;

  await probeSeats({ service: r.service, registry: r.registry, orca: r.orca, log: (l) => r.logs.push(l) });
  await r.seat.chain;

  assert.equal(r.rebinds, 0);
  assert.deepEqual(r.done, []);
  assert.equal(r.seat.queue.size, 1);
  assert.equal(r.logs.some((l) => /stale handle/.test(l)), false);
});

test("busy then idle yields one notification after a real done synthesis", async () => {
  let idle = false;
  const r = classifyRig({
    isIdle: async () => idle,
  });
  r.seat.onStatus("working");
  r.seat.onHints([hint(1)]);
  await r.seat.chain;

  await probeSeats({ service: r.service, registry: r.registry, orca: r.orca, log: () => {} });
  await r.seat.chain;
  assert.equal(r.notices.length, 0, "still busy-deferred");

  idle = true;
  await probeSeats({ service: r.service, registry: r.registry, orca: r.orca, log: () => {} });
  await r.seat.chain;
  assert.deepEqual(r.done, ["done"]);
  assert.equal(r.notices.length, 1, "exactly one wake after idle");
  assert.equal(r.seat.queue.size, 0);
});

test("missing_handle error rebinds by stable pane and delivers", async () => {
  const r = classifyRig({
    isIdle: async (h) => {
      if (h === "term_1") throw new Error("terminal not found");
      return true;
    },
  });
  r.seat.onStatus("working");
  r.seat.onHints([hint(1)]);
  await r.seat.chain;

  await probeSeats({ service: r.service, registry: r.registry, orca: r.orca, log: (l) => r.logs.push(l) });
  await r.seat.chain;

  assert.equal(r.rebinds, 1);
  assert.equal(r.notices.length, 1);
  assert.ok(r.logs.some((l) => /missing handle/.test(l)));
  assert.equal(r.logs.some((l) => /hit a stale handle/.test(l)), false);
});

test("proven stale_handle (list shows new handle for same tab/leaf) rebinds once", async () => {
  const r = classifyRig({
    isIdle: async (h) => {
      if (h === "term_1") throw new Error("rpc failed"); // unknown → prove via list
      return true;
    },
    listTerminals: async () => [{ handle: "term_2", tabId: "t", leafId: "l", worktreeId: "wt" }],
  });
  r.seat.onStatus("working");
  r.seat.onHints([hint(1)]);
  await r.seat.chain;

  await probeSeats({ service: r.service, registry: r.registry, orca: r.orca, log: (l) => r.logs.push(l) });
  await r.seat.chain;

  assert.equal(r.rebinds, 1);
  assert.equal(r.notices.length, 1);
  assert.ok(r.logs.some((l) => /stale handle proven/.test(l)));
});

test("unknown error with alive handle does not rebind or advance the cursor", async () => {
  const r = classifyRig({
    isIdle: async () => {
      throw new Error("rpc failed");
    },
    listTerminals: async () => [{ handle: "term_1", tabId: "t", leafId: "l", worktreeId: "wt" }],
  });
  r.seat.onStatus("working");
  r.seat.onHints([hint(1)]);
  await r.seat.chain;

  await probeSeats({ service: r.service, registry: r.registry, orca: r.orca, log: (l) => r.logs.push(l) });
  await r.seat.chain;

  assert.equal(r.rebinds, 0);
  assert.equal(r.seat.queue.size, 1);
  assert.deepEqual(r.done, []);
  assert.equal(r.logs.some((l) => /stale handle/.test(l)), false);
});

test("permission_denied does not rebind", async () => {
  const r = classifyRig({
    isIdle: async () => {
      throw Object.assign(new Error("orca terminal wait: required permission missing"), { code: "FORBIDDEN" });
    },
  });
  r.seat.onStatus("working");
  r.seat.onHints([hint(1)]);
  await r.seat.chain;
  await probeSeats({ service: r.service, registry: r.registry, orca: r.orca, log: (l) => r.logs.push(l) });
  assert.equal(r.rebinds, 0);
  assert.equal(r.seat.queue.size, 1);
  assert.ok(r.logs.some((l) => /permission_denied/.test(l)));
});

// ── Scope cut (Alpha, after round-2 reject): honesty only, no provenance capture ────────

test("scope-cut (a): lost exec-deadline provenance is unknown/timeout_unproven, never proven timeout", { timeout: 20000 }, async () => {
  let killedByDeadline = false;
  const orca = makeOrca({
    cli: process.execPath,
    exec(cli, args, options, callback) {
      execFile(cli, ["-e", "setTimeout(() => {}, 60000)", "--", ...args], options, (error, stdout) => {
        killedByDeadline = error?.killed === true && error?.signal === "SIGTERM";
        callback(error, stdout);
      });
    },
  });
  let failure;
  try {
    await orca.isIdle("term_old");
  } catch (error) {
    failure = error;
  }
  assert.equal(killedByDeadline, true, "local child really hit the execFile deadline");
  // makeOrca drops killed/signal onto a plain Error with code null — do not invent proven timeout.
  assert.equal(failure.killed, undefined);
  assert.equal(failure.signal, undefined);
  assert.equal(failure.code, null);
  const classified = classifyIdleProbeFailure(failure);
  assert.equal(classified.kind, "unknown");
  assert.equal(classified.reason, "timeout_unproven");
  assert.notEqual(classifyIdleProbeError(failure), "timeout");
  assert.match(formatProbeFailureLog("s", classified.kind, "x", classified.reason), /timeout_unproven/);
});

test("scope-cut (b): nonempty malformed inventory [{}] is malformed_inventory, never missing_handle", async () => {
  const target = { handle: "term_old", worktreeId: "wt", tabId: "tab", leafId: "leaf" };
  const orca = makeOrca({
    cli: "unused",
    exec(_cli, _args, _options, callback) {
      callback(null, JSON.stringify({ ok: true, result: { terminals: [{}] } }));
    },
  });
  assert.equal(await proveHandleState(orca, target), "malformed_inventory");
  assert.notEqual(await proveHandleState(orca, target), "missing_handle");
});

test("scope-cut (b): mixed valid+malformed list is malformed_inventory, never missing_handle", async () => {
  const target = { handle: "term_old", worktreeId: "wt", tabId: "tab", leafId: "leaf" };
  const orca = makeOrca({
    cli: "unused",
    exec(_cli, _args, _options, callback) {
      callback(
        null,
        JSON.stringify({
          ok: true,
          result: {
            terminals: [{ handle: "other", tabId: "other-tab", leafId: "other-leaf" }, {}],
          },
        }),
      );
    },
  });
  assert.equal(await proveHandleState(orca, target), "malformed_inventory");
  assert.notEqual(await proveHandleState(orca, target), "missing_handle");
});
