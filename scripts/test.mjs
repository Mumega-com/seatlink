// `npm test`: the whole seatlink suite. Every test's temp files land in ONE folder made for this
// run under os.tmpdir() (TMPDIR for the child), which is removed afterwards whatever happened, so
// a run never leaves temp folders behind and never touches ~/.mupot-bridge. Extra arguments go to
// `node --test` (for example a single file).
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const root = path.join(import.meta.dirname, "..");
const run = fs.mkdtempSync(path.join(os.tmpdir(), "seatlink-test-run-"));
const state = path.join(run, "state");
fs.mkdirSync(state, { mode: 0o700 });
const files = process.argv.slice(2).length ? process.argv.slice(2) : ["test/*.test.mjs"];
const env = { ...process.env, ORCA_SEATLINK_STATE: state, TMPDIR: run };
let status = 1;
try {
  // TAP on every Node version (22 prints TAP by default, 24 does not), so the output is the same
  // everywhere and a PR body can carry it as is.
  const r = spawnSync(process.execPath, ["--test", "--test-reporter=tap", "--test-timeout=30000", ...files], { cwd: root, stdio: "inherit", env });
  status = r.status ?? 1;
} finally {
  fs.rmSync(run, { recursive: true, force: true });
}
process.exit(status);
