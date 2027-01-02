// A program a test starts ends with the test, also when the runner kills the test file (a time
// limit, kill-witness): then no `t.after` runs, and a service would go on for ever. So the program
// watches the test process itself. Loaded into it with --import.
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";

const owner = Number(process.env.SEATLINK_TEST_OWNER);
if (owner > 0 && owner !== process.pid) {
  // Under a second, so that a test's faster timers (fixtures/loopback.mjs) leave it as it is.
  setInterval(() => {
    try {
      process.kill(owner, 0);
    } catch {
      process.exit(1);
    }
  }, 200).unref();
}

const HERE = pathToFileURL(import.meta.filename).href;

/** `spawn` for a node program, which then ends when this process does. */
export function spawnOwned(args, options = {}, node = process.execPath) {
  const env = { ...(options.env ?? process.env), SEATLINK_TEST_OWNER: String(process.pid) };
  return spawn(node, ["--import", HERE, ...args], { ...options, env });
}

/** What to add to `env` so that every node program started below, by a shell too, ends when this process does. */
export const owned = (env = {}) => ({ SEATLINK_TEST_OWNER: String(process.pid), NODE_OPTIONS: `${env.NODE_OPTIONS ?? ""} --import ${HERE}`.trim() });
