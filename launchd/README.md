# Run seatlink headless on macOS (LaunchAgent)

Orca restarts its idle plugin worker only on `agent.status.changed`. While the worker is
stopped, the in-Orca seatlink holds no wake channel, so Mupot mail waits (it is delayed, never
lost: the cursor only moves on delivery) until something in Orca changes state. On a Mac
that has been hours.

`run-headless.mjs` is the same service without the plugin host. Run it as a per-user
LaunchAgent and it keeps the wake channel open whatever Orca does with the plugin worker.

## What the headless runner needs

- **The same checkout Orca's plugin loads.** It reads `fleets.json` next to itself and the same
  state dir (`~/.mupot-bridge/orca-seatlink`, or `ORCA_SEATLINK_STATE`): `registry.json`,
  `cursors.json`, `receipts.jsonl`, `flights.json`, `seatlink.log`. Nothing is copied or migrated.
- **The Orca app running**, for the `orca` CLI's runtime socket (`/opt/homebrew/bin/orca`). While
  Orca is closed, notices fail and stay pending; they go out once Orca is back.
- **Node 22 or later** at an absolute path. The runner needs `import.meta.dirname` and the
  built-in `WebSocket`, which older Node lacks. launchd does not run your shell profile, so a
  mise/nvm shim does not work; use `mise which node` and check it with `"$(mise which node)" --version`.
  On an older Node the runner exits at once with `mupot-seatlink headless: needs Node 22 or later`
  in `~/Library/Logs/mupot-seatlink-headless.err.log`. It exits 0, and the LaunchAgent restarts
  only non-zero exits (`KeepAlive` → `SuccessfulExit: false`), so it stops instead of
  crash-looping. Until then nothing serves this host: fix `__NODE__` in the plist and load it
  again, or roll back (below).
- **No credentials in the plist.** Token and host-key files are read from the paths in
  `fleets.json` at call time, as in the plugin.

Without `agent.status.changed`, the runner probes a seat's terminal every 20 s while it has
mail pending and delivers once the seat is idle. Nothing is probed when no mail is pending.
Flights are ticked every `flight_tick_ms`.

## How double delivery is prevented: exactly one server per host

A host runs **one** serving seatlink, chosen by static config, never by a live handover:

- Top-level `"serve": "launchd"` in `fleets.json`: the Orca plugin **never serves**. It logs
  `"serve": "launchd" — the LaunchAgent serves this host; this plugin never serves`, touches no
  lock and polls nothing. The LaunchAgent (`run-headless.mjs`) is the only server.
- Without that key (the default), the plugin serves exactly as before. Don't load the LaunchAgent then.

On top of that, with top-level **`"serve_lock": true`** in `fleets.json` (opt-in; this setup turns
it on), `<state dir>/serve.lock` (`lib/serve-lock.mjs`) is a **startup guard** against running a
second server by mistake. **Without `"serve_lock": true` (the default, e.g. a server) there is no lock
file, no mutex and no exit 75: the plugin and the runner behave exactly as 0.1.12.** The guard
is not a lease, and no running server ever takes it from another:

- It is created with `O_EXCL` (mode 0600). It holds a random token, the pid and role, this boot's
  id (Linux `boot_id`, macOS `kern.bootsessionuuid`) and the process start time. The start time
  is time-zone free: Linux `/proc/<pid>/stat` ticks; macOS `ps -o lstart=` run with `TZ=UTC`.
- **A lock is live** while it is from this boot (boot ids are compared only in the same format,
  so a `kern.boottime` fallback never reads as a reboot), its pid is alive, and that pid's start time still
  equals the recorded one. A lock from an earlier boot, a gone pid, or a pid now owned by another
  process (reuse after a crash or reboot, including pid 1 or another user's process) is dead.
  When the pid is alive but no start time is recorded, or it can't be read or is in another
  format, the lock counts as live: refuse rather than guess. A server refuses to start while the
  lock is live, however old the file is. The plugin then stays idle until its next activation.
  The runner exits 75, and launchd retries it every 30 s.
- **A dead lock is replaced at startup only, inside a recovery mutex.** The mutex generation
  `serve.lock.recover.<n>/` is built as a temp dir that already holds the owner record
  `{pid, bootId, startTime}`, then renamed into place. The rename is atomic and fails if the
  generation exists, so a generation without an owner record can never be created. The
  starter that gets it re-reads the lock there and replaces it only if it is still the very dead
  lock it observed (same inode and token, still dead), re-checking inode and token immediately
  before the unlink. A starter that finds a live owner refuses.
  No lock is renamed or deleted without that re-check, and nothing uses tombstones.
- **A mutex left by a crash.** If a starter is SIGKILLed before the rename, only its temp dir
  (`serve.lock.recover-tmp.<token>`) is left, and no starter ever reads it. If it is SIGKILLed
  inside the mutex, the generation stays with its owner record. The next starter checks that
  record by the same rules as the lock (earlier boot, gone pid, reused pid). If the owner is
  provably dead, it moves on to `serve.lock.recover.<n+1>/`. A generation that vanished meanwhile is
  free and is retried, never skipped. An empty generation left by an older 0.1.13 build is simply
  replaced by the rename.
  - It can still refuse in two cases, both logged with the directory's path: a generation that
    has other files but no owner record (not made by this code), or 64 dead generations piled up.
    Remove those directories once no seatlink is starting, or turn `"serve_lock"` off.
  - Dead generations are never deleted automatically, because deleting one could let two starters
    in. Cleaning them up is a filed follow-up.
- **In the plugin, each activation owns its own lock and service, and activations are
  serialized.** A new activation waits for any activation still starting ahead of it. It then
  stops the previous one (drain, release) and only then starts, so a burst of activations during a
  drain ends with the last one serving. A lock held by a live activation in this process is never
  replaced; one left by an activation that is gone is reclaimed.
- A lock file that exists but cannot be read (`EIO`, `EACCES`) is not a verdict on the lock: the
  starter backs off and retries (as for any acquire error), and never replaces it. Only a lock
  that was read but is not JSON (a crash mid-write) counts as malformed, after 60 s.
- Retiring an activation waits for its place in that order and for any drain its loss handler
  started. An activation whose `fleets.json` cannot be read still retires the earlier one, so no
  activation is left serving after a later one took over.
- While serving, the holder checks every 15 s that the lock still carries its token. A missing,
  foreign or unreadable lock (`EIO`...) fails closed: it stops serving and does not try again.
  The same check runs before every seat's Orca send and every flight call or write. The Orca mail
  bridge and alert spool (both off unless configured) check it only when a pass **starts**; see
  the limit below.
- A clean stop (SIGTERM, `launchctl bootout`, plugin `deactivate`) stops every seat at once, so no
  new send or flight tick starts. It then waits up to 45 s for sends and flight ticks already
  out, and only then releases the lock. A flight tick checks the lock before every Mupot call and
  `flights.json` write, so one that outlives its lock sends and saves nothing.
  A send Orca accepted during that drain still advances the cursor, so the next server does not
  re-send it.
- **Known limit: the headless Orca mail bridge and alert spool are not fenced mid-pass or
  drained.** Their timers start a pass only while not stopping and while the lock verifies. A pass
  already running gets no stop or fence signal, and the drain does not wait for it. So a pass
  waiting on an inbox read or an earlier send can still make later Mupot requests and state writes
  after a stop or a lost lock, until the runner exits. The runner can also exit while one of their
  requests or receipts is still outstanding. Their retained state and stable request ids (a mail
  row's `request_id`, `spool:<uuid>`) are unchanged from 0.1.12. This PR adds no fence for them,
  and no claim is made about duplicate or late-write effects in that window. Both are off unless `orca_mail_bridge` /
  `alert_spool` is configured.

Wakes stay as they were: no `--retry-request` replay ids, and the cursor advances only on Orca's
confirmed acceptance. A duplicate "you have mail" notice is possible after an ambiguous failure,
as before. A lost one is not.

**An Orca plugin older than 0.1.13 ignores both `"serve"` and the lock.** It would serve alongside
the runner and wake seats twice. Upgrade the plugin first (step 1 below).

## Switch over

From the seatlink folder Orca loads (`cd <that folder>`; with an npm install, `seatlink plugin-path` prints it). `seatlink service install` does steps 2 and 5 for you:

1. **Make sure Orca runs plugin 0.1.13 or later, with the guard on.** Update that checkout to the
   merged version. Add the top-level key `"serve_lock": true` to `fleets.json` (next to
   `"fleets"`), then restart Orca. Check that the plugin took the lock:

   ```sh
   grep 'serve lock' ~/.mupot-bridge/orca-seatlink/seatlink.log | tail -3
   # expect: serve lock: acquired as orca-plugin pid NNNN
   ```

   If no `serve lock` line appears, the old plugin is still loaded (or `"serve_lock"` is not
   `true`). Stop here.

2. **Render and check the plist** (it is not loaded yet):

   ```sh
   NODE="$(mise which node)"; DIR="$PWD"
   sed -e "s#__NODE__#$NODE#g" -e "s#__SEATLINK_DIR__#$DIR#g" -e "s#__HOME__#$HOME#g" \
     launchd/com.mumega.mupot-seatlink.plist > ~/Library/LaunchAgents/com.mumega.mupot-seatlink.plist
   plutil -lint ~/Library/LaunchAgents/com.mumega.mupot-seatlink.plist
   grep -c __ ~/Library/LaunchAgents/com.mumega.mupot-seatlink.plist   # must print 0
   ```

3. **Quit Orca.** The plugin stops its seats, drains and releases the lock. Mail waits (pending,
   not lost) until step 5.

4. **Set the server to launchd.** Add the top-level key `"serve": "launchd"` to `fleets.json` in
   this checkout (next to `"fleets"`), and check it parses:

   ```sh
   node -e 'const c=require("./fleets.json"); if (c.serve!=="launchd" || c.serve_lock!==true) throw new Error("serve/serve_lock not set"); console.log("ok")'
   ```

5. **Load the LaunchAgent, then reopen Orca:**

   ```sh
   launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.mumega.mupot-seatlink.plist
   launchctl print gui/$(id -u)/com.mumega.mupot-seatlink | grep -E 'state|pid|last exit'
   grep -E 'serve lock|serve": "launchd' ~/.mupot-bridge/orca-seatlink/seatlink.log | tail -3
   # expect: serve lock: acquired as headless pid NNNN
   # after reopening Orca: fleets.json "serve": "launchd" — ... this plugin never serves
   ```

   The plugin's **Mupot Seatlink: status** command now says `not serving: fleets.json "serve": "launchd"`.
   If the runner logs `serve lock held by orca-plugin` instead, Orca was still running the old
   activation. Quit Orca: launchd retries the runner every 30 s, and it starts once that pid is gone.

## Roll back

1. Stop the runner and remove the agent:

   ```sh
   launchctl bootout gui/$(id -u)/com.mumega.mupot-seatlink
   rm ~/Library/LaunchAgents/com.mumega.mupot-seatlink.plist
   ```

   `bootout` sends SIGTERM. The runner stops every seat, drains in-flight sends and releases the lock.
   `bootout` can return before that has ended. Until `launchctl print` with the same name says it
   cannot find the service, `bootstrap` may be refused with "5: Input/output error".
2. Remove `"serve": "launchd"` from `fleets.json`. Also remove `"serve_lock": true` to get exactly
   the 0.1.12 behaviour back, with no lock file at all.
3. Restart Orca. The plugin serves as before. If `"serve_lock"` is still on, look for
   `serve lock: acquired as orca-plugin` in `seatlink.log`.

Until step 3, nothing serves: mail waits, it is not lost. Roll the plugin itself back below 0.1.13
only after the LaunchAgent is booted out. Remove `"serve"` before that too: older plugins ignore
it anyway.

## Operating notes

- Restart the runner after editing `fleets.json` (it reads it at start):
  `launchctl kickstart -k gui/$(id -u)/com.mumega.mupot-seatlink`.
- stderr goes to `~/Library/Logs/mupot-seatlink-headless.err.log`; everything else is in
  `seatlink.log`.
- Run exactly one server per host. The lock only catches mistakes.
- A stale `serve.lock` needs no manual cleanup: the next start replaces it once its process is
  gone (or its pid was reused, or the host rebooted).
  Delete it by hand only when no seatlink runs at all. Deleting it under a running server makes
  that server stop at its next check (within 15 s). The plugin stays stopped until its next
  activation. launchd restarts the runner, which takes the lock again only at that new start.
