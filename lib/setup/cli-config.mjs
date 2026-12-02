// Where the CLI finds the config, given its deps (so tests can point it at a temp home and never at
// this checkout's own fleets.json).
import fs from "node:fs";
import { resolveConfig, parseConfig } from "../config-file.mjs";

export const configLocation = (deps) => resolveConfig({ env: deps.env, home: deps.home, sibling: deps.siblingConfig });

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
