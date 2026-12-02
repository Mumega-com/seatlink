# Changelog

All notable changes to mupot-seatlink. Versions follow [semver](https://semver.org): a patch
release fixes, a minor release adds, a major release may need you to act (it says what, here).
Each release is the git tag `vX.Y.Z` on [Mumega-com/seatlink](https://github.com/Mumega-com/seatlink)
with the package file attached; `seatlink update` installs the newest one.

**Config compatibility.** Every `fleets.json` written for 0.1.x keeps working, unchanged. A config
without `config_version` is version 1. A future format change will upgrade old files in memory
(the file on disk is only rewritten when you run a command that says so), and a config written by a
newer seatlink is refused with a plain message instead of being misread.

## [0.2.1] — 2026-12-02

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
