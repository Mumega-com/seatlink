// A hint is "mail landed for this agent": routing metadata only, never a message body.
//
// Every transport (today's per-seat SSE, the fleet event channel) is normalised through
// toHint() at the boundary, so a body can never reach a notice, a receipt or a log line
// even when the transport carries one. The seat reads its mail through its own Mupot inbox.
//
// Hints are not deliveries. A notice says "you have unread mail, read your inbox", and the
// agent then reads EVERY unread row. That is what makes dropping or coalescing hints safe:
//   - seqs are assigned in commit order (one D1 writer), so when a notice for seq N goes
//     out, every row below N had already landed and the read that follows sees it;
//   - a replayed or late hint at or below the notified floor is therefore redundant.
// D1 stays canonical. Losing a hint delays a notice, it never loses mail.

export const MAX_TRACKED = 50;

const HINT_FIELDS = ["id", "seq", "from_agent", "kind", "request_id", "in_reply_to", "target_seat", "project_id", "created_at"];

// Dispatches reach an external runtime as inbox rows from the `mupot-dispatch` sender with
// request_id `dispatch-inbox:<receiptId>` (Mupot src/bus/fleet-bridge.ts).
export function isDispatch(h) {
  return h.from_agent === "mupot-dispatch" || String(h.request_id ?? "").startsWith("dispatch-inbox:");
}

// Untargeted mail (no target_seat) is what Mupot routes through Home once the agent has one: only the Home holder
// (chat selector + home_lease, after home_claim) consumes it. A selector-less read still PEEKS it, so the wake fires.
export function isUntargeted(h) {
  return h.target_seat === null || h.target_seat === undefined;
}

export function toHint(raw) {
  if (!raw || typeof raw !== "object") return null;
  const seq = Number(raw.seq);
  if (typeof raw.id !== "string" || !raw.id || !Number.isSafeInteger(seq) || seq <= 0) return null;
  const h = {};
  for (const k of HINT_FIELDS) h[k] = raw[k] ?? null;
  h.seq = seq;
  return h;
}

// Pending hints for one seat, bounded. It tracks at most `max` ids, and past that it only counts
// them, so a 10k backlog costs a counter instead of 10k entries. `floor` is the highest seq
// already announced. Anything at or below it is a replay.
export class HintQueue {
  constructor({ max = MAX_TRACKED, floor = 0 } = {}) {
    this.max = max;
    this.floor = floor;
    this.clear();
  }

  clear() {
    this.ids = new Map(); // id -> hint, at most `max`
    // Rows past the cap are remembered as a range, not as ids. Without this the envelope was
    // rebuilt from `ids` alone and silently lost the seq of anything untracked, so the next
    // notice advanced the floor only as far as the last *tracked* row while clearing rows above
    // it — those replays then arrived again as duplicates.
    this.untracked = { count: 0, minSeq: Infinity, maxSeq: 0, dispatches: 0, untargeted: 0 };
    this.count = 0;
    this.minSeq = Infinity;
    this.maxSeq = 0;
    this.dispatches = 0;
    this.untargeted = 0;
  }

  get size() {
    return this.count;
  }

  // Returns true if the hint is new.
  add(h) {
    if (!h || h.seq <= this.floor || this.ids.has(h.id)) return false;
    // Past the tracking cap a duplicate can't be told from a new row, so rows at or below
    // maxSeq are treated as replays. The count stays a lower bound, which a notice can say.
    if (this.count >= this.max && h.seq <= this.maxSeq) return false;
    if (this.ids.size < this.max) {
      this.ids.set(h.id, h);
    } else {
      const u = this.untracked;
      u.count++;
      u.minSeq = Math.min(u.minSeq, h.seq);
      u.maxSeq = Math.max(u.maxSeq, h.seq);
      if (isDispatch(h)) u.dispatches++;
      if (isUntargeted(h)) u.untargeted++;
    }
    this.count++;
    this.minSeq = Math.min(this.minSeq, h.seq);
    this.maxSeq = Math.max(this.maxSeq, h.seq);
    if (isDispatch(h)) this.dispatches++;
    if (isUntargeted(h)) this.untargeted++;
    return true;
  }

  // Everything pending as one batch. The caller clears it after a successful notice.
  snapshot() {
    return {
      count: this.count,
      minSeq: this.minSeq,
      maxSeq: this.maxSeq,
      ids: [...this.ids.keys()],
      overflow: this.untracked.count,
      dispatches: this.dispatches,
      untargeted: this.untargeted,
    };
  }

  // After a notice: everything up to maxSeq has been announced.
  settle() {
    this.floor = Math.max(this.floor, this.maxSeq);
    this.clear();
  }

  // Settle exactly what a notice covered — every row at or below `batch.maxSeq` — and leave
  // anything that arrived after the snapshot alone.
  //
  // Retiring is by id, and every retired row is subtracted. An earlier version subtracted only
  // `batch.count`, so a delayed hint whose seq sat below the snapshot max was deleted but never
  // accounted for: the queue kept a phantom row with no ids and rebuilt its envelope as
  // `through + 1` — a seq that had not arrived. The next notice advanced the floor to that
  // invented seq, and a real message at it could then be dropped as a replay without ever being
  // announced. Commit order assigns seqs; it does not impose arrival order, so this is reachable.
  settleThrough(batch) {
    const through = Number.isFinite(batch?.maxSeq) ? batch.maxSeq : 0;
    if (through <= 0) return this.settle();
    this.floor = Math.max(this.floor, through);
    let retired = 0;
    for (const [id, h] of [...this.ids]) {
      if (h.seq <= through) {
        this.ids.delete(id);
        retired++;
      }
    }
    // Untracked rows are known only as a range, so they can be retired only when the whole range
    // is at or below `through`. A straddling range is kept: at worst the next notice re-announces
    // a row the read check will drop, which is far cheaper than pretending a seq arrived.
    if (this.untracked.count > 0 && this.untracked.maxSeq <= through) {
      retired += this.untracked.count;
      this.untracked = { count: 0, minSeq: Infinity, maxSeq: 0, dispatches: 0, untargeted: 0 };
    }
    this.count = Math.max(0, this.count - retired);
    this.recomputeEnvelope();
  }

  // Rebuild min/max/dispatches from what is actually still pending: the tracked hints plus the
  // untracked range. Never invents a seq, and keeps untracked dispatches so a notice can still
  // tell the seat to settle those through task receipts.
  recomputeEnvelope() {
    let min = Infinity;
    let max = 0;
    let dispatched = 0;
    let untargeted = 0;
    for (const h of this.ids.values()) {
      min = Math.min(min, h.seq);
      max = Math.max(max, h.seq);
      if (isDispatch(h)) dispatched++;
      if (isUntargeted(h)) untargeted++;
    }
    if (this.untracked.count > 0) {
      min = Math.min(min, this.untracked.minSeq);
      max = Math.max(max, this.untracked.maxSeq);
      dispatched += this.untracked.dispatches;
      untargeted += this.untracked.untargeted;
    }
    if (this.count === 0) return this.clear();
    this.minSeq = min;
    this.maxSeq = max;
    this.dispatches = dispatched;
    this.untargeted = untargeted;
  }
}
