// Where the CLI finds the config, given its deps (so tests can point it at a temp home and never at
// this checkout's own fleets.json).
import { serviceConfigFile } from "./service-install.mjs";
import fs from "node:fs";
import { resolveConfig, parseConfig } from "../config-file.mjs";

// A service of ours that was set up to read another file keeps deciding where the config is: what it
// wakes is what the commands read and write. ORCA_SEATLINK_CONFIG and a checkout's own file come first.
export function configLocation(deps) {
  const found = resolveConfig({ env: deps.env, home: deps.home, sibling: deps.siblingConfig });
  const service = found.source === "user" ? serviceConfigFile({ platform: deps.platform, home: deps.home }) : null;
  return service ? { file: service, source: "service" } : found;
}

// { file, source, config, error }: config null when the file does not exist yet.
export function loadConfigOrNull(deps) {
  const { file, source } = configLocation(deps);
  if (!fs.existsSync(file)) return { file, source, config: null, error: null };
  try {
    return { file, source, config: parseConfig(fs.readFileSync(file, "utf8"), file), error: null };
  } catch (e) {
    return { file, source, config: null, error: e };
  }
}
