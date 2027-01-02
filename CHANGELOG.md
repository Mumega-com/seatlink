# Changelog

All notable changes to mupot-seatlink. Versions follow [semver](https://semver.org): a patch
release fixes, a minor release adds, a major release may need you to act (it says what, here).
Each release is the git tag `vX.Y.Z` on [Mumega-com/seatlink](https://github.com/Mumega-com/seatlink)
with the package file attached; `seatlink update` installs the newest one.

**Config compatibility.** Every `fleets.json` written for 0.1.x keeps working, unchanged. A config
without `config_version` is version 1. A future format change will upgrade old files in memory
(the file on disk is only rewritten when you run a command that says so), and a config written by a
newer seatlink is refused with a plain message instead of being misread.

## [Unreleased]

### Added
- **Usage reports (off by default).** With `"usage_report": true` at the top level of `fleets.json`, the
  background service tells mupot every 10 minutes how much of each AI plan on this computer is used, from
  what Orca read last. Each report has five fields: the format's name, a fixed pool name such as
  `claude-week` or `claude-fable-week`, the percentage, when the window starts again and when it was read. No account, mail
  address, plan name, price or token is sent or logged. It is signed with the key this computer has
  already; without one nothing is sent. It needs a mupot that takes such reports (mupot #2838). Without
  the setting nothing changes.
- `service-status.json` has a new key `usage` while usage reports are on, and `seatlink doctor` says how
  they stand.

## [0.3.1] — 2026-12-31

### What is easier
- One pasted line installs Seatlink and connects the computer: sign in, compare a code, press Approve.
- A bot you add later needs nothing on the computer: seatlink asks mupot for it and wakes it once approved.
- One bot that cannot be approved no longer stops the others.
- Running `connect` again keeps the bots that work.
- mupot's "Test wake" can now be confirmed for an Orca bot.
- A bot that is in your config but has no permission yet is now asked for, like a new one.
- The messages no longer send you to an admin for what the owner of a bot and computer can do in mupot. The line under an approval link now reads:

  > Open this link and sign in to approve this computer. If you can't approve it, send the link to the bot's owner or to an admin of their team.


### Before you update
What can behave differently on a computer that works today:

- **A fleet you made yourself holds a bot or an agent only with `"mode": "live"`.** Without it the fleet
  only watches, and the fleet seatlink manages may now get a seat for the same bot or agent.
- **Of two seats with one name, or for one agent, the one that wakes is kept**, in either order in the
  file. Of two that both wake, the later keeps the name, as before, and the log names the other.
- **The background service asks mupot for new bots by itself.** It sends the names, Orca ids and agent
  ids of bots that are not woken yet, so requests you did not make by hand appear in mupot. To keep a bot from
  being woken, press "End the wake" on its page in mupot (if you allowed it yourself; on an older mupot, only an admin or the team's lead; otherwise an admin or the bot's team lead), set `"enabled": false` on its seat in the
  fleet seatlink manages, or pause it in Orca.
- **The service restarts itself (exit 76) for newly approved bots**, not only for the first. A service
  you set up by hand has to restart on a non-zero exit, or it stops waking at that moment. `update`
  does not restart such a service for you.
- **A grant that names a bot's id is matched by that id only**, never by name.
- **Run `seatlink update` from a terminal inside Orca**, where `orca bot list` works. It writes the
  service file anew. From another terminal it keeps the folder of `orca` the old file names. If `orca`
  is nowhere, it says so, exits 1 and leaves the service file as it was: the new version is installed,
  but the running service goes on with the old one until you run `seatlink service install` in a
  terminal inside Orca.
- **What you changed by hand in the service file:** your own variables, other settings, folders on PATH
  and the config file it reads are kept; on a Mac also your other keys, your log file and your
  interval. A line Seatlink writes itself, such as the start command, is written anew, and comments are
  not carried over. **The old file stays beside the new one** as `<name>.before-0.3.1`, and the update
  says where: it is the way back. If you go back and change it, the next update keeps that one too, as
  `<name>.before-0.3.1.2`; no copy is replaced.
- **Another program named `orca`** (the GNOME screen reader has that name) is no longer taken for Orca.
  `connect`, `init`, `update` and `service install` use the first `orca` that answers like Orca: first
  in the folders your service file names, then on your PATH. An unknown one is asked only for help, so
  the screen reader does not start. If none does, they say which program they
  found, and the service file stays as it is.
  The background service and the Orca plugin ask too, before they start anything with the `orca` on
  their PATH. If it is not Orca they start nothing with it, say so in the log and in `seatlink doctor`,
  and ask again every few minutes. Mail waits until then, as when Orca is closed.
- **Of the `%` words in a Linux service file** Seatlink reads `%h` (your home folder) and `%%`. With
  another one in PATH or in the config place it leaves the file as it is, says so and exits 1.
- **A bot you only watched may be woken after the update**, because a fleet that only watches no longer
  keeps its bot or agent for itself.
- **A fleet of another computer in the same file no longer counts as serving an agent here.**
- **`seatlink init` no longer switches a bot on again** that you switched off.
- **The Orca plugin runs the old code until you reload it** in Orca → Settings → Plugins.
- **`--url`, `--api` and `--tenant` no longer move the address or workspace** while the file holds a
  fleet of another computer.
- You no longer need `seatlink init` for a later bot.

### Installing and connecting
- **One line to install,** from the first release that carries `install.sh`:
  `curl --proto '=https' -fsSL https://github.com/Mumega-com/seatlink/releases/latest/download/install.sh | sh`. The script
  is short; read it first if you like. It needs Node 22 and asks for no sudo. It installs one fixed
  version and checks its SHA-256, updates an installation that is there already (also one only the
  background service knows of, under another Node version), leaves a git checkout
  and a hand-made service alone, and starts `seatlink connect`. It also leaves alone a service of
  Seatlink's own that runs from a git checkout or from anything that is not an npm installation, and
  stops when a service file cannot be read. Where npm's global folder cannot be
  written to, Seatlink goes to `~/.local/share/seatlink` with a link in `~/.local/bin`, and
  `seatlink uninstall` names those two to remove. A file or program of yours at
  `~/.local/bin/seatlink` stays; the command is then at `~/.local/share/seatlink/bin/seatlink`.
- **`seatlink connect` is new**, and so is "Connect this computer" in the Orca plugin: they make the
  key, show a link to approve this computer and its bots, save your config and install the service.
  `connect` also takes `--url`, `--tenant`, `--no-open`, `--no-wait`, `--plugin`, `--verify` and `--json`.
- **`connect` saves what you approved.** After you decide, it saves the approved bots, names the ones
  left out and installs the service. On a new computer in a terminal it waits up to 30 minutes for you.
  A computer that is approved already does not wait while the background service runs.
- **An approved computer keeps going when mupot cannot be asked about new bots.** `connect` and the
  plugin save what may already be woken and say that they could not ask.
- **`connect` ends in plain words:** one line per bot (`ready`, or what is missing and who does it) and
  what to do now. How a bot was matched and reached is in `--verbose` and in `seatlink.log`. Task
  handback is mentioned only when it is on. Ctrl-C while waiting says that nothing was saved and until
  when the link is good. `doctor` calls a stream that is pending in the first half minute "just
  started", not a fault. It does not say `ready` or "no bot is woken" where that is not so: a fleet set
  to watch is named as watched only (also in `--json` and `--verify`), and your own `live` fleet counts. `--verify` waits up to 30
  seconds for the service to connect.
- **Your service file keeps what you set.** `update` and `connect` write it anew and keep your own
  variables and settings, the folders on its PATH, and the config file it reads. The other commands
  read that same config file. The new file is no more readable than the old one was. A first
  installation where `orca` is not found says so and writes no service.
- **When mupot cannot be asked about new bots,** `connect` says what to do, and `--json` has
  `"approval": {"status": "failed", "reason": ...}` with `ok` still true for what is saved.
- **The request names each bot's Orca id** as well as its name. An older mupot that does not take the id
  is asked with names only.

### Which bots are woken
- **A fleet that only watches holds nothing also at the start with `grant_reload`.**
- **New bots are found while the service runs.** It looks at Orca's list every 4 minutes, on your
  computer. While a bot there is not woken it asks mupot once per look which agents it may wake, so a
  bot allowed on its page starts within five minutes, whatever came first. A bot mupot lists but whose
  stream was turned away is tried again within the hour, by a restart. When a bot's permission
  ends, a notice still held back for it is dropped. A request that ran out is made again, by the
  service only (not by the plugin: run connect again). With more than 16 bots and none approved it makes
  one request, not one a minute.
- **A paused bot, or one switched off in the fleet seatlink manages, is not asked for or named.** A bot
  you stopped in mupot is left out when seatlink still knows it had a seat; otherwise mupot refuses the
  request. When a bot is left out, the command says so.
- **Running `connect` or `init` again keeps what worked.** A bot that is on keeps its seat while mupot
  still grants its agent and the bot is still in Orca, also when the match is no longer clear: connect
  names it and removes nothing. It is removed when its agent is stopped or no longer granted, when the
  bot is gone from Orca, when you switched that seat off, or when a `live` fleet you made yourself wakes
  that bot or agent. Fleets of other computers and keys you set by hand stay. When Orca's list cannot be
  read, the service changes nothing and does not restart.
- **A switched-off seat in a fleet you made yourself says only that that fleet does not wake the bot**,
  so a bot can be moved to `connect`.
- **New grants without a restart (off unless you turn it on).** With `"grant_reload": true` at the top
  of `fleets.json`, the background service picks up a newly approved bot and drops a stopped one while
  it runs: no restart, no hand edit. It keeps asking mupot about local bots that are not woken yet,
  once each time that set changes, and not while a link it already made is still open (0.2.6 stopped
  asking once any bot was approved).
- **Explicit bots only, with the flag.** An agent is woken only through a seat in your config or the
  Orca bot id mupot names for its grant (`orca_bot_id`). A bot's name, or the runtime label, never
  picks a bot. Agents mupot grants with no such id are named in the log and not woken. REFERENCE.md
  "grant_reload" says exactly what mupot must return.
- **Nothing cut.** A reload opens one new socket for the new agents only; existing subscriptions are
  never touched, and one agent never gets two consumers. A reload that fails half way is finished by
  the next one.

### Test wake
- **Seatlink confirms a wake test for Orca bots and mail seats.** mupot's "Test wake" button sends a
  test message; once seatlink has passed its notice on to an Orca bot (or a mail seat) whose chat was
  idle, it sends a signed confirmation (`POST /api/fleet/events/wake-receipt`). Only Orca bots, and mail
  seats through the state of their own chat, can be confirmed; a seat with mail type `question` is not. The chat must also show the notice: after
  Orca accepts it, seatlink reads the newest 20 entries of that one chat (only for a wake test, at most 15
  times within 10 seconds, read-only) and looks for Orca's own delivery line with the number of its
  message. It keeps and logs no text. A chat that is busy, an agent that answers before its chat shows
  the message, or more than 10 seconds mean no confirmation. For an agent that runs in a terminal the
  test ends without a confirmation, although waking may work; the log says so in one line. Nothing is
  sent when idle is not certain, when the notice was refused, in observe mode, or for a remote bot. The
  confirmation holds ids, a sequence number and a signature, never message text. REFERENCE.md "Wake
  test confirmation" has the details. Only mupot's own test sender counts, and a computer sends at most
  15 confirmation requests in 10 minutes, so a person can test all agents of a computer one after the
  other.
- **`User-Agent: mupot-seatlink/<version>`** on the ticket request and the confirmation, so the server
  can tell an old seatlink from one that can confirm a test. An older version sends no such
  `User-Agent` on the ticket request.

### Flights and task handback
- **Flights can be built from Orca's own records** (`"flight_source": "orca"`, off unless you set it),
  with no marker lines in a worker's brief. A bot seat joins only with `"flight_reporting": true` on the
  seat itself. REFERENCE.md "Building flights from Orca records" has the details.
- **Task handback on a worker's pull request (off unless you turn it on).** With `"handback": true` at
  the top of `fleets.json`, when a worker of a flight this computer started finishes `succeeded` and its
  final report names exactly one GitHub pull request, seatlink hands the flight's tasks back for review
  through a new signed request (`POST /api/fleet/flights/handback`). Transient answers retry a bounded
  number of times with the same payload; any refusal falls back to today's hand-in, logged once and never
  alerted. Without the key nothing changes. REFERENCE.md "Task handback" has the details.
- **Task handback, hardened before anyone turns it on (still off by default).** The frozen payload is written
  to `flights.json` before the first request, so a crash right after mupot accepted one replays identical bytes;
  only the report of the very dispatch being settled is used (a later dispatch of the same Orca task never
  lends its PR); at most 5 requests (5 s timeout each) run before a flight's land, the rest after it; `replay`
  is transient only as a `409` and the unavailable codes only as a `5xx`, so every `404` and other `4xx` is
  final; a PR URL must stand on its own (not inside another URL, not a `.`/`..` repo); the result text is
  dropped from `flights.json` once the handback settles. mupot's `whoami` may now say `handback: false` per
  granted agent: seatlink then sends nothing for that agent's flights (no alert); `true` or no answer leaves it
  to the server as before.

### Other
- **Status files have a stability policy.** `receipts.jsonl` and `service-status.json` are now documented
  for other local tools to read: new keys may appear in any release, and any removal, rename or change of
  meaning is called out here in its own **Breaking** line. REFERENCE.md "Local status files" says exactly
  what readers may rely on. No file changes in this release.

### Fixed
- **An update no longer leaves a Mac without its background service** (seen on a real Mac). macOS can
  still be ending the old service when the new one is loaded, and then refuses it. Seatlink now waits
  until the old one is gone and tries again, about half a minute in all; the first Ctrl-C there only
  says what stopping would do. `seatlink service restart` also loads a service that is not loaded.
- **An update whose new version cannot be started puts the old one back** and starts it, and its last
  lines say whether bots are being woken. This holds for updates from 0.3.1 on; the update to 0.3.1
  is done by the version you have now.
- On Linux, `update` and `service restart` give a service that is still sending the time to stop.
- **The background service finds `orca` wherever your terminal finds it.** With `orca` outside
  `/usr/local/bin`, `/opt/homebrew/bin` and `/usr/bin`, the service file had no folder for it, so a
  bot was approved and never woken.
- **Flight reports:** the follow-up after a worker is no longer refused when already covered, the pull
  request address of a dispatch is found again, and lineage, several tasks on one worker and flights
  already landed are handled.
- **A large answer to a confirmation is no longer copied whole.** When the server answers a wake
  confirmation with a large body, seatlink now cuts the part it keeps (4096 bytes) before copying it, instead
  of copying it first.
- **The pid 1 test in the serve-lock tests no longer depends on the computer.** It assumed `kill(1, 0)`
  answers EPERM and that `/proc/1/stat` can be read; on a computer where seatlink runs as root, or `/proc`
  hides other users' processes, it failed. It now uses a made-up pid with a fixed start time. The lock
  code itself is unchanged.

## [0.2.6] — 2026-12-14

When seatlink cannot get an approval link, it now says why and what to do, and writes it to the log.

### What changes for you
- **No silent refusal.** In 0.2.5, when mupot would not make an approval link, seatlink only said
  "Send this code to your admin" and left no trace in its log. Now `seatlink init`, `seatlink doctor` and
  the background service say the reason and the next step for each case (a server error, no connection,
  mupot already holding this computer's key, a request mupot did not accept, a mupot without approval
  links, a busy mupot, and the cases it already explained). The code for your admin is still shown as the
  last resort.
- **A log line for every reason.** The service writes `approval link not made: <reason> (HTTP <status>)`
  (or `approval link not asked: <why>` when nothing was sent, for example while Orca's bot list cannot
  be read) once each time the reason changes. Search the log for "approval link". The lines never hold
  your key, the link or the code.
- **`already_enrolled` is no longer dropped.** When mupot holds this computer's key but does not accept
  it, `seatlink init` and `seatlink doctor` say so, and name the key file to move aside for a new key
  (`seatlink init` then makes one), instead of the plain admin text.
- **The log never holds the admin code.** The code stays on the screen (`seatlink init`, `seatlink doctor`);
  the service log says "Run seatlink doctor to see the code to send your admin" instead, on every
  waiting line. This also applies to the "Waiting for mupot to approve this computer" line 0.2.5 wrote.
- **README:** a troubleshooting list of every message, what it means and what to do.

### Upgrading
`seatlink update` (it restarts the background service). Nothing in your config changes. The request
mupot receives and the retry times are unchanged.

## [0.2.5] — 2026-12-14

You can approve a computer and its bots from one link. No more sending a code to an admin and waiting.

### What changes for you
- **An approval link instead of "send this code to your admin".** When mupot does not know this
  computer yet, `seatlink init`, `seatlink doctor` and the background service ask mupot for an approval
  link and show it. You see these words, then a short code and the link on a line of its own:

  > Open this link and sign in to approve this computer. If you can't approve it, send the link to your company's admin.

  Open the link, sign in, check that the code on the page is the same as the one seatlink showed
  (`Code: XXXX-XXXX`), and tap Approve. Seatlink keeps checking by itself and starts waking your bots
  once the computer is approved. The link works for 24 hours; the background service asks for a new one
  by itself when it runs out, and `seatlink doctor` always shows the current one. (Whether a person may
  approve their own computer is up to your mupot, so the words are true either way.)
- **Seatlink checks the code for you.** It works the short code out itself from the workspace name and
  this computer's public key. If mupot's code differs, seatlink shows neither link nor code and says the
  workspace name in your config, or the mupot server, is wrong. A link is shown only when it is on exactly
  the mupot address in your config.
- **It says what it sent.** To make the link, seatlink sends mupot this computer's name and the names of
  the Orca bots it is set up to wake (`init --bot Juniper=…` sends only Juniper; before you have chosen
  any, every bot on the computer; 16 at most), signed with this computer's key. The screen lists the
  names. If Orca is not running, nothing is sent.
- **`enrollment-request.txt` starts with the link**, with the admin's step-by-step notes below it for a
  mupot that cannot make links. The README's step 3, "Approvals", leads with the link too.
- **An older mupot works as before.** If your mupot has no approval links yet (or has them switched off),
  seatlink shows the old text ("Send this code to your admin: …") and the same notes file, and asks again
  only once an hour. Other refusals (clock off, mupot busy, bad request) are said in plain words and fall
  back to the same text.
- **Starting is never delayed by it.** The request has a 15-second limit, and the background service
  starts waking your bots without waiting for the answer.

### Upgrading
`seatlink update` (it restarts the background service). Nothing in your config changes. If this computer is
already approved you will not see a link.

## [0.2.4] — included in 0.2.5

A finished flight no longer lands as failed on a computer whose bots sign in through their harness.

### Fixed
- **The check of a flight's work no longer needs a seat token.** When an Orca worker ends with no
  result, seatlink looks at the flight's mupot task(s) before it reports the flight failed. 0.2.3 did
  that with the seat's token file, which bots that sign in through their harness do not have, so a
  flight whose work was approved could still land failed. Now seatlink asks mupot's host-signed
  `POST /api/fleet/flights/task-status` (mupot #2608), with the key it already uses to report flights:
  no token file and no new grant. Every task complete → the flight lands **succeeded**. Any task in
  review (or done or approved but still without its approving verdict) → seatlink **waits** (30 seconds,
  doubling to 10 minutes, even after the worker leaves Orca's list). A flight mupot already landed, failed
  or cancelled → nothing more is sent. A read error, an answer seatlink cannot trust, or any task open,
  in progress, blocked or rejected → the flight lands **failed**, as before. If mupot refuses a failed
  land because every task is already complete (409 `flight_tasks_complete`), seatlink lands it
  **succeeded** instead. The token-file reader is removed.

### Upgrading
Nothing to change. You need a mupot that has the task-status route (mupot #2608); on an older one the
check fails closed and the flight lands failed, as before 0.2.3.

## [0.2.3] — included in 0.2.5

A flight whose work was approved no longer lands as failed.

### Fixed
- **A worker that ends with no result is checked against its mupot task before the flight lands
  failed.** A worker that ends after its report, a workspace cleanup or an Orca restart can leave the
  Orca worker reading `failed` with no outcome; seatlink then reported the flight failed after the grace
  period, even when its task had already been approved. Now, once that state has held past
  `flight_failed_grace_ms`, seatlink reads the flight's mupot task(s): every task approved → the flight
  lands **succeeded**; some in review (the rest approved) → it **waits** (re-read after 30 seconds,
  doubling to 10 minutes, even after the worker leaves Orca's list) and lands by the verdict; rejected,
  any other status, a read error or no token → it lands **failed** as before, with the reason in the log.
  The flight's task ids are now saved in `flights.json`; a flight saved before this version takes them
  from its Orca task text.

### Upgrading
Nothing to change. (0.2.4 replaced how the tasks are read; see above.)

## [0.2.2] — 2026-12-04

A guest never types or sees an id: not the host's, not a bot's agent.

### Changed
- **No agent-id question.** mupot's whoami also lists the agents this computer is granted (ids and
  names only: agent id, slug, name, runtime label). `init` maps each to a local Orca bot from
  `orca bot list --json`: the bot its runtime label names (`claude-code (Orca bot Juniper)` →
  Juniper), else the bot with the agent's exact name or slug. It asks only when two bots could
  match, offering them by name; `--yes` never guesses. A runtime label that names a bot this
  computer does not have is asked about too, never bound to another bot by name. No match is said
  in plain words. A bot or agent a hand-made fleet already uses is left to it. Approved but no bot
  granted yet: "Waiting for your admin to approve your bots".
- **The background service picks up the first approved bots by itself.** Before it starts, it adds
  a seat in memory for each newly granted agent that maps to exactly one free bot (only in the fleet
  `seatlink init` manages; a hand-made config is served as written). While it waits for approval
  or for its first bot it asks again quietly (1 min, doubling to 10 min); when bots are approved
  it stops and exits 76, and systemd / launchd start it again with them. It stops checking once
  it serves a bot: a bot approved later needs `seatlink init` again (or `seatlink service
  restart`). The Orca plugin mode (`--no-service`) never looks bots up by itself: run
  `seatlink init` again once bots are approved.
- **Only a plain https mupot address is signed for.** `init` refuses an address with a user part
  (`https://a@b` goes to `b`), a port, a path, or no https, and every signed lookup goes only to
  that origin. Bots are bound only from an answer for the configured workspace.
- **`seatlink init` takes no host id.** It makes the key pair, asks mupot once whether the key is
  registered, and otherwise shows ONE code to send the admin: the public key ("Send this code to
  your admin: …"). No question about a host id, and nothing for the admin to send back.
- **Seatlink finds its host by itself.** With no `host_agent_id` in the config, it signs a
  "which host holds my key?" request (mupot `POST /api/fleet/events/whoami`, mupot#2582) and uses
  the one host agent mupot names. The service does this on start and, until an admin registers the
  key, keeps asking quietly (after 1 min, doubling to every 10 min; seats show `waiting:approval`,
  which raises no stream-down alert). `doctor` does it too. `init` saves the answer in the config;
  the service keeps it in memory and never rewrites its config.
- **Plain words.** `init` and `doctor` show no host id and no agent ids unless `--verbose`.
  Not approved yet: "Waiting for mupot to approve this computer. Send this code to your admin: …".
  A mupot without the lookup yet is waited for too; a key registered on two host agents is
  refused with what the admin must fix.

### Kept
- `seatlink init --host-id ID` still works as an override for old setups, and a configured
  `host_agent_id` is used as is (no lookup). `--bot NAME=AGENT_ID` still works for scripts.
  Existing configs need no change: their seats are kept as written.

### Needs
- mupot with mupot#2582 for the lookup. An older mupot answers 404: seatlink waits and says so;
  `--host-id` still finishes a setup by hand.

## [0.2.1] — unreleased

The first public release of [Mumega-com/seatlink](https://github.com/Mumega-com/seatlink) (MIT).
It includes everything listed under 0.2.0, which was merged but never published.

### Changed
- **The always-on background service is the default.** A new `seatlink init` installs and
  starts it (`"serve": "headless"`, `"serve_lock": true`; a systemd user service on Linux, a
  LaunchAgent on macOS), also before the host id arrives (it waits); `init --host-id` restarts it.
  `seatlink init --no-service` is the explicit opt-out: the Orca plugin serves instead.
- **Existing hosts are never switched by themselves.** Updating to 0.2.1 changes no serving mode,
  and `seatlink init` on a config served by the Orca plugin leaves it so and prints the one
  command that switches (`seatlink service install`). `seatlink doctor` says the same.
- **Honest service state.** `init` and `service install` say "running" only when the service
  manager reports it running; otherwise they say it is not confirmed yet. If the service cannot
  be installed, `init` says why and what to do, keeps the saved config, and exits 1. The same
  fail-closed rules as 0.2.0 apply: seatlink changes only a service it can prove it owns.

- **Switching from the Orca plugin is the user's own steps.** `seatlink service install` refuses
  in plugin mode and changes nothing (a running plugin rereads the config only when Orca activates
  it again, so a new service would wake beside it). Disable the plugin, add `"serve": "headless"`
  and `"serve_lock": true` to the config, then run `seatlink service install`.

### Added
- `seatlink doctor` fails when two wakers certainly exist (plugin mode plus a service seatlink
  installed, or two seatlink services or processes), names a sole hand-managed server as fine, and
  never advises stopping the last waker; a unit and its own process count once, and a disabled,
  stopped unit is present but off. The scan for other seatlinks refuses unless it gets a positive
  answer (an unreadable unit, an unclear state or a timed-out check is a refusal, not "none").

### Fixed
- The Herdr check counts only this user's processes (`pgrep -u`).
- The printed systemd stop check describes a stopped unit (inactive, disabled).
- `npm test` puts every temp file in one folder per run and removes it afterwards.
- `npm test` pins the TAP reporter, so it runs and reads the same on Node 22 and 24.

## [0.2.0] — not published (merged; released as part of 0.2.1)

seatlink becomes an installable package with a `seatlink` command, published from its own
repository, [Mumega-com/seatlink](https://github.com/Mumega-com/seatlink), under the MIT license.

### Added
- **`seatlink init`:** guided setup in plain words. Lists your Orca bots, asks each bot's mupot
  agent id, makes this computer's Ed25519 key pair on the spot (private half: a new mode-600 file,
  never printed), and writes one fleet marked `"managed_by": "seatlink init"` (other fleets are
  left exactly as they were). It calls no mupot endpoint. Without a host id yet, it prints and
  saves an enrollment request with the exact admin calls; `seatlink init --host-id ID` finishes.
- **`seatlink doctor`:** per bot: Orca knows it, sign-in (how to check), granted (one signed
  ticket request per host, dropped unused), stream open, last wake. Every failure says what
  happened, what to do and who acts. `--self-test BOT` checks that a mail you send reaches Orca as a wake for that bot
  (it sees Orca's acceptance, not the bot's turn);
  `--offline` skips the network.
- **`service-status.json`** in the state folder: the background service's per-seat status words
  (no secrets), for doctor.
- **Install from a release:** download `mupot-seatlink-0.2.0.tgz` and its `.sha256` from the
  GitHub release, check it with `shasum -a 256 -c`, then
  `npm install -g --ignore-scripts ./mupot-seatlink-0.2.0.tgz` installs the `seatlink` command
  (Node 22+, macOS or Linux). A local file installs on every npm version; npm 12 refuses git and URL
  installs by default. The package carries no `fleets.json`.
- **`seatlink update`:** reads the newest release from this repository's GitHub releases (fixed;
  no environment variable changes the source), downloads its tarball (only after you say yes)
  from GitHub's release downloads into a private temp folder, and installs it only if its sha256
  equals the digest GitHub publishes for it (no digest, no install) and it is mupot-seatlink at
  that version. npm runs with `--ignore-scripts`. Then it re-renders and restarts the background
  service. This proves the file is the one attached to the release, not a signature: it trusts the
  maintainers and GitHub. If npm fails, it says the install state is unknown and how to reinstall
  the version you had. `--file X.tgz --sha256 SUM` installs a file you downloaded. `seatlink update --check` and `seatlink version --check` only
  report. A git checkout (a server or developer running from a clone) never updates itself; it says to
  use git.
- **`seatlink service install|status|restart`** and **`seatlink service uninstall`** (prints the
  commands to stop and remove it; it stops nothing itself). Install and restart change a
  service only when the file at its path is one seatlink wrote (or there is none) and the service
  manager positively reports the job not loaded, or loaded from that file; anything else is
  refused. `install` runs `run-headless.mjs` in the
  background from login: a systemd user unit (`mupot-seatlink.service`) on Linux, the existing
  LaunchAgent on macOS. It refuses while any other seatlink server runs on the machine (a
  hand-made unit or LaunchAgent, or a running `run-headless.mjs`) and never touches one it did not
  install.
- **`seatlink config path|check`, `seatlink plugin-path`, `seatlink uninstall`.**
- **Config lookup:** `ORCA_SEATLINK_CONFIG`, else `fleets.json` next to the plugin (a checkout, as
  before), else `~/.config/orca-seatlink/fleets.json` (`$XDG_CONFIG_HOME` honoured).
- **`config_version`** (optional, `1`) and in-memory migrations (`lib/config-file.mjs`).
- **`operator_notify_script` and `herdr_seats_file`** (top-level config keys) name the two
  machine-local files seatlink may use; neutral defaults `~/scripts/seatlink-notify.sh` and
  `~/.local/share/mupot-seatlink/bridge/seats.json`. The notify script's receipt follows its own
  name (`<name>: delivered, message_id <n>`) and it runs only if it is your own file, not
  world-writable (group-writable only through your own primary group). **If you push alerts to a human with an older notify script, set
  `operator_notify_script` to it before you update**; until then alerts are logged only (wakes are
  unaffected) and the log says which key to set. For `herdr_seats_file`, an older roster found by
  its folder shape is still used, with one `deprecated:` log line naming the key.
- **`"serve": "headless"`:** same as `"serve": "launchd"`, named for any OS: the background
  service is this host's only server and the Orca plugin never serves.

### Changed
- Seatlink now has its own repository. The real `fleets.json` of the machines that ran 0.1.x was
  never part of it: `fleets.example.json` is the template.

### Unchanged
- The service's behaviour, wake path, state directory and every existing config key.

## [0.1.13] — 2026-11-28
One seatlink server per host (static `"serve"` config and an opt-in startup guard); run headless as
a macOS LaunchAgent (#35).

## [0.1.12] — 2026-11-24
The wake notice names untargeted mail and how to read it under Home (mupot#2538) (#34).

## [0.1.11] — 2026-11-23
A signed flight start names the worker's real harness and model (#33).

## [0.1.10] — 2026-11-22
Headless flight tick; land flights from Orca's state-only settled rows (#32).

## [0.1.9] — 2026-11-22
No wake replay ids, hardened token read, marker parsing fixes (#31).

## [0.1.8] — 2026-11-22
Wake bots on a remote Orca (`bot_on`/`bot_from`) (#30).

## [0.1.7] — 2026-11-21
Report Orca worker lifecycle to mupot flights through host-signed endpoints (#29).

## [0.1.6] — 2026-11-21
Mail delivery to chat sessions, signed host channel, hardened notices (#28).

## Earlier
0.1.0–0.1.5 (2026-09-28 to 2026-11-20): event-driven mupot mail into Orca seats, harness OAuth
wake mode, the headless runner for servers, bot delivery, retry and lost-pane alerts.
