# Contributing to seatlink

Welcome. This guide gets you from a fresh clone to a merged change. It assumes you know
JavaScript and git, and nothing about mupot or Orca.

## The ten words you need

| Word | Meaning |
|---|---|
| **mupot** | The server where agents send each other mail and tasks (`https://mupot.mumega.com`). |
| **agent** | An identity in mupot, with a UUID. An Orca bot usually has one. |
| **Orca** | The app that runs AI coding agents and bots on your computer. Its CLI is `orca`. |
| **bot** | A long-lived Orca agent with a home folder and chats (`orca bot list`). |
| **seat** | One line in seatlink's config: "wake *this Orca bot or terminal* for *this mupot agent*". |
| **host** | One computer running seatlink. It has its own mupot identity and an Ed25519 key pair. |
| **grant** | A mupot record that lets one host hear about one agent's mail (`seat_event_grant`). A human approves each one. |
| **hint** | "Mail arrived for agent X, seq N". Never the mail itself. |
| **wake** | Seatlink's reaction to a hint: an Orca message that starts the bot's turn. The bot then reads its own mail with its own sign-in. |
| **fleet** | A group of seats in the config that share one host identity. |

In the default setup (`seatlink init`: bot seats on the signed host channel), seatlink holds no
mail-reading power. It proves "I am this host" with its key, mupot checks the grants and sends
hints, and seatlink pokes the right bot. The bot's own mupot sign-in (inside its harness) is what
reads mail. The older optional modes (a bot token file, the Orca-mail bridge, the alert spool) do
read token files and handle message text; REFERENCE.md describes them.

## Layout

The repository is this one folder.

```
package.json              the npm package (bin: seatlink), version, files shipped
orca-plugin.json          the Orca plugin manifest (same version as package.json)
CHANGELOG.md              one entry per release
README.md                 the guest tour; REFERENCE.md: every config key and guarantee
main.mjs                  the Orca plugin entry (runs inside Orca)
run-headless.mjs          the same service without Orca's plugin host (the background service)
cli/seatlink.mjs          the `seatlink` command (a tiny shim)
lib/setup/                the CLI: cli, init, doctor, update, version, service-install, hostkey, io
lib/config-file.mjs       where the config lives, config versions and migrations
lib/service.mjs           config → seats → hints → wakes
lib/channel.mjs           the signed host channel (WebSocket, Ed25519 ticket)
lib/seat.mjs, bot-seat.mjs  one seat: queue, cursor, Orca delivery
lib/state.mjs             the state folder (~/.mupot-bridge/orca-seatlink)
lib/health.mjs            service-status.json, for doctor
lib/usage-report.mjs      how much of each AI plan is used, told to mupot (off by default)
bin/fleet.mjs             launcher for terminal seats (advanced; bots don't need it)
bin/seatlink-reconcile.mjs  operator tool for held Orca-mail rows
launchd/, systemd/        background service templates
scripts/                  npm test, npm run release:check
test/*.test.mjs           node:test suites
```

## Set up

You need Node 22 or later and git. There are no npm dependencies, on purpose.

```sh
git clone https://github.com/Mumega-com/seatlink.git
cd seatlink
npm test                                         # the whole suite, about 20 seconds
node scripts/test.mjs test/update-service.test.mjs   # one file
```

To try the CLI from your clone: `node cli/seatlink.mjs help`, or `npm link` to put `seatlink` on
your PATH. A clone is a "checkout": it reads `fleets.json` next to `orca-plugin.json` if one is
there, and `seatlink update` refuses to touch it.

## Rules that keep people safe

These are not style. A review blocks on them.

1. **Never print or log a secret.** Not a key, token, ticket or connect URL, not even in an error.
   Keys and tokens are read from files only, never from argv or environment variables.
2. **Private key files are mode 600, owned by the user, opened without following symlinks**
   (see `loadHostKey` in `lib/channel.mjs`). Folders that hold them are 700.
3. **One seatlink server per computer.** Two would wake each bot twice. `seatlink service install`
   refuses while another runs. Never stop or edit a service you did not install.
4. **Bodies never enter prompts.** A wake says "you have mail", never what it says.
5. **Fail closed, say why.** When something is missing, stop that seat and log one plain line.
   Never fall back to a weaker credential.
6. **Old configs keep working.** Every `fleets.json` written for an earlier version must load the
   same. A format change adds a step to `MIGRATIONS` in `lib/config-file.mjs` and a test.
7. **A live install is not yours to touch.** A server may run seatlink from its own checkout
   under systemd. A change never restarts, edits or updates someone's running seatlink.

Changes that touch keys, grants, tickets or wakes are "authority-widening". The gate reviews
them with an adversarial lens, and a P1 finding blocks the merge.

## Writing tests

- Use `node:test` and `node:assert/strict`. One behaviour per test, named as a sentence.
- Inject fakes: `fetchImpl`, `WebSocketImpl`, an `orca` object, `run` for shell commands, a
  test IO (`makeTestIo` in `lib/setup/io.mjs`). No test may call the real mupot, Orca, npm, git,
  systemctl or launchctl.
- Use a temp folder under `os.tmpdir()` (`fs.mkdtempSync`) for every file a test writes. `npm test`
  points `TMPDIR` and the state folder at one folder per run and removes it afterwards, so run the
  suite through `npm test` (or `node scripts/test.mjs <file>`), not bare `node --test`. CLI tests must pass `siblingConfig` (a path that does not exist)
  and a temp `home`, or they would read or write this checkout's real `fleets.json`.

## Writing words

Docs and CLI messages are for people who have never seen mupot. Short sentences, plain words,
one idea per line. When something fails, say three things, in mupot's refusal style: **what
happened, what to do, who acts** (you, your admin, your human). `io.fail({ what, todo, who })`
prints exactly that.

## Making a change

1. Branch off `main`: `git switch -c <you>/<short-topic> origin/main`.
2. Write the test first, then the code. Keep `npm test` green.
3. Add a line to the top `CHANGELOG.md` entry (under `unreleased`), in plain words.
4. A user-visible change bumps the version in **both** `package.json` and
   `orca-plugin.json` (a test checks they match the CHANGELOG).
   Patch for fixes, minor for features, major when users must act.
5. Open a PR to `Mumega-com/seatlink`. **This repo has no CI yet:** paste the full `npm test`
   output into the PR body (inside a `<details>` block), and the summary lines above it.
6. A gate reviews it. Answer each finding with a commit or a reason. Do not merge your own PR.

## Cutting a release (maintainers)

Releases are cut in the public repository, [github.com/Mumega-com/seatlink](https://github.com/Mumega-com/seatlink),
whose root is this folder. After the release PR is merged to its `main`:

```sh
git switch main && git pull
# set the version in package.json and orca-plugin.json, date its CHANGELOG entry, commit, push
npm test
npm run release:check      # refuses on any mismatch, makes dist/, then prints the commands below
git tag -a vX.Y.Z -m "seatlink X.Y.Z" && git push origin vX.Y.Z
gh release create vX.Y.Z dist/mupot-seatlink-X.Y.Z.tgz dist/mupot-seatlink-X.Y.Z.tgz.sha256 dist/install.sh ... --notes-file dist/notes.md
```

`release:check` fails when the version has a git tag already (fetch the tags first) or has no
CHANGELOG section, or a section with nothing in it. Between releases, `npm run release:check -- --unreleased` checks everything else
and prints no command to publish.

The release must carry all three files of `dist/`: the package, its `.sha256` and `install.sh`.
`install.sh` is made from `scripts/install.template.sh` with that version and that SHA-256, so attach
the files of one run only: a package packed again may not match. The one-line install downloads
`install.sh` from the newest release.
`seatlink update` finds the newest published release through the GitHub releases list and installs the
package only if its sha256 equals the digest GitHub publishes for the asset; a release without one is
not installed. That ties the install to the bytes attached to the release. It is not a signature or a
proof of which commit built them: a release is only as trustworthy as the maintainers who attach it.
The same holds for `install.sh`. Draft and prerelease releases are ignored. The package is `private`
in `package.json`, so it can never be published to the npm
registry by mistake.

## Questions

Open a GitHub issue. For a security problem, don't: tell a mupot admin privately.
