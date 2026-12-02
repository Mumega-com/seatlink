#!/usr/bin/env node
// Offline operator reconciliation for a held Orca source history.  This never sends mail.
import fs from "node:fs";
import crypto from "node:crypto";
import { CURSOR_FILE, retryFileForSeat, loadOutbox, replaySourceHold } from "../lib/orcamail.mjs";
import { writeJson } from "../lib/state.mjs";

const id = value => typeof value === "string" && /^[A-Za-z0-9_.-]{1,100}$/.test(value);
const read = file => JSON.parse(fs.readFileSync(file, "utf8"));

export function reconcileHistory({ seat, agent, expectedHoldKey, ackHistory = false, cursorFile = CURSOR_FILE } = {}) {
  try {
    if (!id(seat) || typeof agent !== "string" || !agent || typeof expectedHoldKey !== "string" || !expectedHoldKey || !ackHistory) return { ok: false, reason: "arguments" };
    const cursors = read(cursorFile); const cursor = cursors?.[seat];
    if (!Number.isSafeInteger(cursor) || cursor < 0) return { ok: false, reason: "cursor" };
    const retryFile = retryFileForSeat(cursorFile, seat), holdFile = `${retryFile}.hold.json`;
    const hold = read(holdFile);
    const loaded = loadOutbox(retryFile, seat, agent);
    if (!loaded.ok) return { ok: false, reason: "retry" };
    const replay = replaySourceHold({ hold, outbox: loaded.value, seat, agent, cursor, expectedHoldKey });
    if (!replay.ok) return { ok: false, reason: replay.reason };
    const retry = replay.value;
    writeJson(retryFile, retry); // durable custody precedes archival
    const archiveFile = `${holdFile}.resolved-${crypto.randomUUID()}.json`;
    fs.renameSync(holdFile, archiveFile);
    return { ok: true, imported: retry.rows.length, archiveFile };
  } catch { return { ok: false, reason: "invalid" }; }
}

// The command line, also run by the old repo-root path (a shim that imports this module).
export function main(a = process.argv.slice(2)) {
  const values = new Map();
  const flags = new Set(["--seat", "--agent", "--expect-hold", "--cursor-file"]);
  let invalid = false, acknowledged = false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] === "--ack-history" && !acknowledged) { acknowledged = true; continue; }
    if (!flags.has(a[i]) || values.has(a[i]) || !a[i+1] || a[i+1].startsWith("--")) { invalid = true; break; }
    values.set(a[i], a[++i]);
  }
  const result = invalid ? { ok: false, reason: "arguments" } : reconcileHistory({ seat: values.get("--seat"), agent: values.get("--agent"), expectedHoldKey: values.get("--expect-hold"), ackHistory: acknowledged, cursorFile: values.get("--cursor-file") || CURSOR_FILE });
  process.stdout.write(JSON.stringify(result) + "\n");
  process.exitCode = result.ok ? 0 : 1;
}

if (import.meta.main) main();
