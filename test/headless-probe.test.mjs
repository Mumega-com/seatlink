// One test per gate finding (task 6fe49f49 round 2).
import { test } from "node:test";
import assert from "node:assert/strict";
import { Seat } from "../lib/seat.mjs";
import { HintQueue, toHint } from "../lib/hints.mjs";
import { probeSeats } from "../lib/probe.mjs";

// Cursor: tui-idle throws; worktree-ps fallback reports done → probe synthesises done.

const spec = { seat: "seat-claude", mupot_agent_id: "5eed00c1", mupot_token_file: "/nonexistent" };
const hint = (seq) => toHint({ id: `m${seq}`, seq, from_agent: "alpha" });

function makeSeat({ orca, registry } = {}) {
  const receipts = [];
  const cursors = {};
  const seat = new Seat({
    spec,
    fleet: "my-mac",
    live: true,
    orca:
      orca ||
      {
        async isIdle() {
          return true;
        },
        async sendPrompt() {
          return { accepted: true, stages: ["turn_started"] };
        },
        async readTail() {
          return [];
        },
        async listTerminals() {
          return [];
        },
      },
    registry: registry || { lookup: () => ({ handle: "term_1", worktreeId: "wt", tabId: "t", leafId: "l" }), rebind: async () => null },
    receipt: (kind, f) => receipts.push({ kind, ...f }),
    setCursor: (id, seq) => (cursors[id] = seq),
    log: () => {},
  });
  return { seat, receipts, cursors };
}

// ── #2 (inherited, lib/seat.mjs) — settle only through the sent snapshot ────────────────
test("a hint that arrives during the send survives the settle and is notified next", async () => {
  const notices = [];
  const pendingSends = [];
  let holdNext = true; // only the first send is held open, so the late hint lands mid-send
  const orca = {
    async isIdle() {
      return true;
    },
    async sendPrompt(_h, text) {
      notices.push(text);
      if (holdNext) {
        holdNext = false;
        await new Promise((r) => pendingSends.push(r));
      }
      return { accepted: true, stages: ["turn_started"] };
    },
    async readTail() {
      return [];
    },
    async listTerminals() {
      return [];
    },
  };
  const { seat, cursors } = makeSeat({ orca });
  seat.onStatus("done");
  seat.onHints([hint(20)]);
  await new Promise((r) => setTimeout(r, 10)); // the send is now in flight
  assert.equal(pendingSends.length, 1, "the first send really is held open");
  seat.onHints([hint(21)]); // arrives after the snapshot was taken
  pendingSends.shift()();
  await seat.chain;

  assert.equal(notices.length, 1, "one notice so far");
  assert.match(notices[0], /m20/);
  assert.equal(seat.queue.size, 1, "the later hint is still pending, not swallowed");
  assert.equal(seat.queue.floor, 20, "the floor only covers what was sent");

  // The queued follow-up must actually go out once the turn ends.
  seat.onStatus("done");
  await seat.chain;
  assert.equal(notices.length, 2, "the late hint is announced on the next turn");
  assert.match(notices[1], /m21/);
  assert.equal(cursors["5eed00c1"], 21);
});

test("settleThrough keeps the envelope honest for the rows that remain", () => {
  const q = new HintQueue();
  for (const seq of [1, 2, 3]) q.add(hint(seq));
  const batch = q.snapshot();
  q.add(hint(4));
  q.settleThrough(batch);
  const rest = q.snapshot();
  assert.equal(rest.count, 1);
  assert.deepEqual(rest.ids, ["m4"]);
  assert.equal(rest.minSeq, 4);
  assert.equal(rest.maxSeq, 4);
  assert.equal(q.floor, 3);
});

test("settleThrough settles the whole batch when nothing arrived late", () => {
  const q = new HintQueue();
  for (const seq of [7, 8]) q.add(hint(seq));
  const batch = q.snapshot();
  q.settleThrough(batch);
  assert.equal(q.size, 0);
  assert.equal(q.floor, 8);
  assert.equal(q.snapshot().minSeq, Infinity, "empty queue looks empty");
});

// ── #1 (run-headless) — a stale handle is recovered, pending mail is not cleared ────────
function probeRig({ staleHandle = false, idle = true, idleDelayMs = 0 } = {}) {
  const notices = [];
  const done = [];
  const logs = [];
  let handle = staleHandle ? "stale" : "term_1";
  let rebinds = 0;
  const orca = {
    async isIdle(h) {
      if (idleDelayMs) await new Promise((r) => setTimeout(r, idleDelayMs));
      if (h === "stale") throw new Error("terminal not found");
      return idle;
    },
    async sendPrompt(_h, text) {
      notices.push(text);
      return { accepted: true, stages: ["turn_started"] };
    },
    async readTail() {
      return [];
    },
    async listTerminals() {
      return [];
    },
  };
  const registry = {
    lookup: () => ({ handle, worktreeId: "wt", tabId: "t", leafId: "l" }),
    rebind: async () => {
      rebinds++;
      handle = "term_2";
      return { handle: "term_2", worktreeId: "wt", tabId: "t", leafId: "l" };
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
  return { seat, service, orca, registry, notices, done, logs, get rebinds() { return rebinds; } };
}

test("a stale handle is rebound and retried, so pending mail is delivered", async () => {
  const r = probeRig({ staleHandle: true });
  r.seat.onStatus("working");
  r.seat.onHints([hint(1)]);
  await r.seat.chain;
  assert.equal(r.notices.length, 0, "deferred while busy");

  await probeSeats({ service: r.service, registry: r.registry, orca: r.orca, log: () => {} });
  await r.seat.chain;

  assert.equal(r.rebinds, 1, "the registered pane was re-resolved once");
  assert.deepEqual(r.done, ["done"], "the idle finding was still reported after the rebind");
  assert.equal(r.notices.length, 1, "pending mail was delivered, not cleared");
  assert.equal(r.seat.queue.size, 0);
});

test("a probe that cannot recover the pane leaves the mail pending", async () => {
  const r = probeRig({ staleHandle: true });
  r.registry.rebind = async () => {
    throw new Error("no stable pane");
  };
  r.seat.onStatus("working");
  r.seat.onHints([hint(1)]);
  await r.seat.chain;

  await probeSeats({ service: r.service, registry: r.registry, orca: r.orca, log: () => {} });
  await r.seat.chain;

  assert.deepEqual(r.done, [], "no idle claim was invented");
  assert.equal(r.seat.queue.size, 1, "mail still pending for the next event");
});

// ── #5 (run-headless) — an observation that overlapped a delivery is discarded ──────────
test("an idle probe that overlapped a delivery does not report done for the new turn", async () => {
  const r = probeRig({ idle: true, idleDelayMs: 40 });
  r.seat.onStatus("working");
  r.seat.onHints([hint(1)]);
  await r.seat.chain;

  const probing = probeSeats({ service: r.service, registry: r.registry, orca: r.orca, log: () => {} });
  await new Promise((res) => setTimeout(res, 10));
  r.seat.onStatus("done"); // turn ends mid-probe → notice goes out
  await r.seat.chain;
  assert.equal(r.notices.length, 1);
  assert.equal(r.seat.status, "working", "assumed busy after a notice");

  await probing; // the measurement lands late
  await r.seat.chain;

  assert.deepEqual(r.done, [], "the stale observation was discarded, not turned into `done`");
  assert.equal(r.seat.status, "working", "the seat is still considered busy mid-turn");
  assert.equal(r.seat.inflight !== null, true, "inflight survives, so the next hint still probes");
});

test("a probe that saw no delivery still reports done", async () => {
  const r = probeRig({ idle: true });
  r.seat.onStatus("working");
  r.seat.onHints([hint(1)]);
  await r.seat.chain;
  await probeSeats({ service: r.service, registry: r.registry, orca: r.orca, log: () => {} });
  await r.seat.chain;
  assert.deepEqual(r.done, ["done"]);
  assert.equal(r.notices.length, 1);
});

// ── Codex round 3 on #7: the settle envelope must never be invented or lost ─────────────
test("settleThrough subtracts a delayed lower-seq hint instead of inventing a seq", () => {
  const q = new HintQueue();
  q.add(hint(20));
  const snap = q.snapshot();
  assert.equal(snap.maxSeq, 20);

  // Commit order assigns seqs; it does not impose arrival order, so seq 19 can land late.
  q.add(hint(19));
  q.settleThrough(snap);

  const rest = q.snapshot();
  assert.equal(q.size, 0, "both rows are retired: the notice at 20 made the seat read everything unread");
  assert.equal(rest.maxSeq, 0, "no phantom seq is invented");
  assert.equal(rest.minSeq, Infinity);
  assert.equal(q.floor, 20, "the floor stops at what was announced");

  // A real message at the next seq must still be announceable.
  assert.equal(q.add(hint(21)), true, "seq 21 is not mistaken for a replay");
  assert.equal(q.snapshot().maxSeq, 21);
});

test("settleThrough keeps the untracked envelope and its dispatch count", () => {
  const q = new HintQueue({ max: 2 });
  q.add(hint(1));
  const snap = q.snapshot();
  q.add(hint(2));
  q.add(toHint({ id: "m3", seq: 3, from_agent: "mupot-dispatch", request_id: "dispatch-inbox:abc" }));
  q.settleThrough(snap);

  const rest = q.snapshot();
  assert.equal(q.size, 2, "the two stragglers are still pending");
  assert.deepEqual(rest.ids, ["m2"]);
  assert.equal(rest.overflow, 1);
  assert.equal(rest.maxSeq, 3, "the untracked row's seq is not lost");
  assert.equal(rest.minSeq, 2);
  assert.equal(rest.dispatches, 1, "an untracked dispatch is still called out in the notice");
});

test("settleThrough retires an untracked range that is wholly below the snapshot", () => {
  const q = new HintQueue({ max: 1 });
  q.add(hint(1));
  q.add(hint(2));
  q.add(hint(3));
  const snap = q.snapshot();
  assert.equal(snap.overflow, 2);
  q.settleThrough(snap);
  assert.equal(q.size, 0, "everything at or below the snapshot max is settled");
  assert.equal(q.floor, 3);
  assert.equal(q.snapshot().maxSeq, 0);
});
