// The headless runner's runtime floor: Node 22 or later. lib/state.mjs uses import.meta.dirname
// (Node 20.11+) and lib/channel.mjs defaults to globalThis.WebSocket (on by default from Node 22).
// run-headless.mjs imports this module FIRST, and it imports nothing of seatlink's own, so it is
// evaluated before any module that needs those APIs. On an older runtime it prints why to stderr
// (the LaunchAgent's err log) and exits 0: the LaunchAgent restarts only non-zero exits
// (KeepAlive { SuccessfulExit: false }), so a wrong node path stops once instead of crash-looping.
import { MIN_NODE_MAJOR } from "./node-version.mjs";
export { MIN_NODE_MAJOR };

export function runtimeProblem({
  version = process.version,
  hasDirname = typeof import.meta.dirname === "string",
  hasWebSocket = typeof globalThis.WebSocket === "function",
} = {}) {
  const major = Number(/^v?(\d+)\./.exec(String(version))?.[1]);
  const missing = [...(hasDirname ? [] : ["import.meta.dirname"]), ...(hasWebSocket ? [] : ["globalThis.WebSocket"])];
  if (major >= MIN_NODE_MAJOR && missing.length === 0) return null;
  return (
    `mupot-seatlink headless: needs Node ${MIN_NODE_MAJOR} or later (this is ${version}` +
    `${missing.length ? `; missing ${missing.join(", ")}` : ""}). ` +
    "Point the LaunchAgent's ProgramArguments at a newer node (`mise which node`) and load it again. " +
    "Exiting 0, so launchd does not restart it; nothing was served and no state was touched."
  );
}

const problem = runtimeProblem();
if (problem) {
  process.stderr.write(`${problem}\n`);
  process.exit(0);
}
