#!/usr/bin/env node
// `seatlink`: install, set up, check and update mupot-seatlink. See README.md (repo root).
// Checks the Node version before loading anything that needs Node 22.
const major = Number(/^v?(\d+)\./.exec(process.version)?.[1]);
if (!(major >= 22) || typeof globalThis.WebSocket !== "function") {
  process.stderr.write(
    `seatlink needs Node 22 or later (this is ${process.version}).\n` +
      "  What to do: install Node 22+ (https://nodejs.org, or `brew install node` on macOS), then run seatlink again.\n" +
      "  Who acts: you\n",
  );
  process.exit(1);
}
// `seatlink doctor | head` closes the pipe early: stop quietly instead of crashing.
process.stdout.on("error", (e) => {
  // While a service is being started (it listens for Ctrl-C), a closed pipe must not end this.
  if (e.code === "EPIPE") return process.listenerCount("SIGINT") ? undefined : process.exit(process.exitCode ?? 0);
  throw e;
});
const { main } = await import("../lib/setup/cli.mjs");
process.exitCode = await main(process.argv.slice(2));
