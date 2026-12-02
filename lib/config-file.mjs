// Where seatlink's config (fleets.json) lives, which config versions this build reads, and how
// a config is written back safely. Shared by the service (lib/state.mjs) and the CLI.
//
// Lookup order, first match wins:
//   1. ORCA_SEATLINK_CONFIG                 explicit path (tests, the systemd unit, power users)
//   2. <plugin dir>/fleets.json             a git checkout: read exactly as in 0.1.x
//   3. <config home>/fleets.json            an installed package (`npm install -g`); written by
//                                           `seatlink init`. <config home> is
//                                           $XDG_CONFIG_HOME/orca-seatlink or ~/.config/orca-seatlink
// The installed package never ships a fleets.json, so (2) only ever matches a checkout.
//
// Versions. A file without "config_version" is version 1: every config written before 0.2.0 is
// read exactly as before, with no field renamed and nothing rewritten on disk. A file from a newer
// seatlink is refused with a plain message instead of being half-understood. A future format
// change adds one step to MIGRATIONS (an in-memory upgrade; the file is only rewritten by an
// explicit command), and a test pins that every older shape still loads.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const CONFIG_VERSION = 1;
export const PLUGIN_DIR = path.join(import.meta.dirname, "..");
export const SIBLING_CONFIG = path.join(PLUGIN_DIR, "fleets.json");

export function configHome(env = process.env, home = os.homedir()) {
  const base = env.XDG_CONFIG_HOME && path.isAbsolute(env.XDG_CONFIG_HOME) ? env.XDG_CONFIG_HOME : path.join(home, ".config");
  return path.join(base, "orca-seatlink");
}

export function userConfigFile(env = process.env, home = os.homedir()) {
  return path.join(configHome(env, home), "fleets.json");
}

// Returns { file, source } where source is "env" | "checkout" | "user".
export function resolveConfig({ env = process.env, home = os.homedir(), sibling = SIBLING_CONFIG, exists = fs.existsSync } = {}) {
  if (env.ORCA_SEATLINK_CONFIG) return { file: env.ORCA_SEATLINK_CONFIG, source: "env" };
  if (exists(sibling)) return { file: sibling, source: "checkout" };
  return { file: userConfigFile(env, home), source: "user" };
}

export class ConfigError extends Error {
  constructor(message, { code, next } = {}) {
    super(message);
    this.code = code;
    this.next = next;
  }
}

// One entry per format change: { from, to, up(cfg) -> cfg }. Empty while the format is still 1.
export const MIGRATIONS = [];

// Validates the version and upgrades in memory. Never writes. A version-1 config (with or without
// the key) comes back as the very same object, so the service sees exactly what it saw in 0.1.x.
export function migrateConfig(cfg, file = "fleets.json") {
  if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) throw new ConfigError(`${file}: not a JSON object`, { code: "config_malformed" });
  const raw = cfg.config_version;
  let v = raw === undefined ? 1 : raw;
  if (!Number.isInteger(v) || v < 1) throw new ConfigError(`${file}: config_version must be a whole number 1 or higher`, { code: "config_malformed" });
  if (v > CONFIG_VERSION) {
    throw new ConfigError(`${file} was written by a newer seatlink (config version ${v}; this one reads up to ${CONFIG_VERSION})`, {
      code: "config_too_new",
      next: "Run `seatlink update` to get the newer seatlink, then try again.",
    });
  }
  let out = cfg;
  for (const m of MIGRATIONS) {
    if (m.from === v) {
      out = m.up(out);
      v = m.to;
    }
  }
  return out;
}

export function parseConfig(text, file) {
  let cfg;
  try {
    cfg = JSON.parse(text);
  } catch (e) {
    throw new ConfigError(`${file}: not valid JSON (${e.message})`, { code: "config_malformed", next: "Fix the file by hand, or move it away and run `seatlink init` again." });
  }
  cfg = migrateConfig(cfg, file);
  if (!Array.isArray(cfg.fleets)) throw new ConfigError(`${file}: missing fleets[]`, { code: "config_malformed" });
  return cfg;
}

// Write a whole config atomically, mode 600, keeping the previous file as <file>.bak. Only the CLI
// calls this, and only after the user said yes; the service never rewrites its config.
export function writeConfigFile(file, cfg, { fsImpl = fs } = {}) {
  fsImpl.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  let st = null;
  try {
    st = fsImpl.lstatSync(file);
  } catch {
    st = null;
  }
  // Never follow a symlink here: copying "the old config" through one could copy any file.
  if (st && !st.isFile()) throw new ConfigError(`${file} is not a regular file (a symlink?), so seatlink will not overwrite it`, { code: "config_not_file", next: "Replace it with a regular file, or point ORCA_SEATLINK_CONFIG at the real file." });
  if (st) {
    fsImpl.copyFileSync(file, `${file}.bak`);
    fsImpl.chmodSync(`${file}.bak`, 0o600);
  }
  const tmp = `${file}.${process.pid}.tmp`;
  fsImpl.writeFileSync(tmp, JSON.stringify(cfg, null, 2) + "\n", { mode: 0o600 });
  fsImpl.renameSync(tmp, file);
}
