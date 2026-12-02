// Local state for the Orca seatlink. Kept outside Orca's plugin storage on purpose: `bin/herd`,
// `bin/fleet` and a human with `cat` must be able to read it without going through the plugin.
//
//   ~/.mupot-bridge/orca-seatlink/
//     registry.json    seat -> Orca terminal (written ONLY by bin/fleet, the launcher)
//     cursors.json     per-agent-UUID Mupot seq cursor (advanced only on delivery)
//     receipts.jsonl   hinted / notified / observed (transport receipts only)
//     seatlink.log     human-readable log

import fs from "node:fs";
import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { resolveConfig, parseConfig } from "./config-file.mjs";

export const STATE_DIR =
  process.env.ORCA_SEATLINK_STATE || path.join(os.homedir(), ".mupot-bridge/orca-seatlink");
export const REGISTRY_FILE = path.join(STATE_DIR, "registry.json");
export const CURSOR_FILE = path.join(STATE_DIR, "cursors.json");
export const RECEIPTS_FILE = path.join(STATE_DIR, "receipts.jsonl");
export const FLIGHTS_FILE = path.join(STATE_DIR, "flights.json");
export const LOG_FILE = path.join(STATE_DIR, "seatlink.log");
// ORCA_SEATLINK_CONFIG, else fleets.json next to the plugin (a git checkout, unchanged since 0.1.x),
// else the installed package's ~/.config/orca-seatlink/fleets.json. See lib/config-file.mjs.
export const CONFIG_FILE = resolveConfig().file;

export function ensureStateDir() {
  fs.mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
}

export function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

// Atomic replace so a crash mid-write never leaves a half-written registry or cursor file.
export function writeJson(file, value) {
  ensureStateDir();
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(tmp, file);
}

export function appendLine(file, line) {
  ensureStateDir();
  fs.appendFileSync(file, line + "\n", { mode: 0o600 });
}

// Transport receipts only. `hinted` = Mupot said mail landed, `notified` = Orca accepted the
// notice, `observed` = dry run. Reading and acking mail is recorded by Mupot (read_at, inbox_ack),
// and task settlement by Mupot task receipts and verdicts. This file never claims either.
const RECEIPT_KINDS = new Set(["hinted", "notified", "observed"]);
export function receipt(kind, fields) {
  if (!RECEIPT_KINDS.has(kind)) throw new Error(`unknown receipt kind ${kind}`);
  appendLine(RECEIPTS_FILE, JSON.stringify({ ...fields, kind, at: new Date().toISOString(), via: "orca" }));
}

// A config without "config_version" (every 0.1.x file) is read exactly as before; a newer one is
// refused with a plain message (lib/config-file.mjs).
export function loadConfig(file = CONFIG_FILE) {
  return parseConfig(fs.readFileSync(file, "utf8"), file);
}

// os.hostname() on macOS follows DHCP and can come back as a MAC-address string, which would make
// every fleet look like another machine's. LocalHostName is the stable, user-set name.
export function thisHost() {
  if (process.env.ORCA_SEATLINK_HOST) return process.env.ORCA_SEATLINK_HOST;
  if (process.platform === "darwin") {
    try {
      const name = execFileSync("/usr/sbin/scutil", ["--get", "LocalHostName"], { encoding: "utf8" }).trim();
      if (name) return name;
    } catch {
      // fall through
    }
  }
  return os.hostname().split(".")[0];
}

export function getCursor(agentId) {
  return Number(readJson(CURSOR_FILE, {})[agentId] || 0);
}

export function setCursor(agentId, seq) {
  const cursors = readJson(CURSOR_FILE, {});
  if (Number(cursors[agentId] || 0) >= seq) return;
  cursors[agentId] = seq;
  writeJson(CURSOR_FILE, cursors);
}

// dispatch id -> { flight_id, landed }: the flights THIS host started, so it only ever lands its own.
export const flightStore = { load: () => readJson(FLIGHTS_FILE, {}), save: (v) => writeJson(FLIGHTS_FILE, v) };
